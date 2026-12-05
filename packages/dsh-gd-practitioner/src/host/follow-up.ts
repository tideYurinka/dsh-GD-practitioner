/**
 * Follow-up coaching on a stored Drill Attempt.
 *
 * Playback is a cold read: the attempt's evaluation snapshot comes from storage
 * and its prior follow-up conversation from the Session log, with no Agent
 * woken. A live Coach handle is created only when the learner actually sends a
 * question, and that handle is idle (not disposed) between questions so a quick
 * second follow-up reuses it until the view releases it.
 *
 * Turn 1 is final. Follow-ups append to `followUpCount` and `lastActiveAt` and
 * never touch the stored `evaluation`, whatever the model appends to its reply.
 */
import type { Context } from '@deepseek-ai/cordis'

import type {
  AttemptDetail,
  DrillAttempt,
  FollowUpStreamEvent,
} from '../shared/contract.js'
import { MAX_ATTEMPT_NOTE_LENGTH } from '../shared/contract.js'
import type { AttemptStore } from './attempt-store.js'
import {
  coachAgentOptions,
  installCoachScope,
  userMessage,
  watchCoachTurn,
  type CoachAgentHandle,
  type CoachAgents,
  type TurnEndReason,
} from './attempt-runner.js'
import type { CoachConfig } from './coach-config.js'
import { buildCoachSystemPrompt, buildFollowUpPrompt } from './prompt.js'
import { readFollowUpMessages, type SessionQueryLike } from './session-read.js'

/** The attempt id is not in storage. */
export const ATTEMPT_UNKNOWN = 'attempt/unknown'
/** Only a completed evaluation accepts follow-ups; Turn 1 is still running. */
export const ATTEMPT_NOT_READY = 'attempt/not-ready'
/** A follow-up on this attempt is already in flight. */
export const ATTEMPT_BUSY = 'attempt/busy'
/** A follow-up question was empty after trimming. */
export const ATTEMPT_EMPTY = 'attempt/empty'
/** The personal review note exceeds its character limit. */
export const NOTE_TOO_LONG = 'attempt/note-too-long'

/** Everything the follow-up manager needs from its plugin row. */
export interface FollowUpDeps {
  ctx: Context
  store: AttemptStore
  coach: CoachConfig
}

/** Live pieces of one follow-up turn: its text so far and its settlement. */
class ReplyRun {
  private pending = ''
  private version = 0
  private readonly listeners = new Set<() => void>()
  settled: DrillAttempt | undefined
  failure: string | undefined

  get current(): number {
    return this.version
  }

  /** Take the deltas that arrived since the last read. */
  take(): string {
    const text = this.pending
    this.pending = ''
    return text
  }

  /** Append one streamed delta and wake the subscriber. */
  push(delta: string): void {
    if (delta === '') return
    this.pending += delta
    this.bump()
  }

  /** Mark the turn settled with its persisted attempt. */
  finish(attempt: DrillAttempt): void {
    if (this.settled !== undefined) return
    this.settled = attempt
    this.bump()
  }

  /** Mark the turn failed; the stored attempt keeps its Turn 1 verdict. */
  fail(message: string): void {
    if (this.failure !== undefined) return
    this.failure = message
    this.bump()
  }

  /**
   * Wait for the next change or the subscriber's cancellation.
   * @param since - the version the caller already read.
   * @param signal - subscriber lifetime.
   */
  async wait(since: number, signal: AbortSignal): Promise<void> {
    if (this.version !== since || signal.aborted) return
    await new Promise<void>(resolve => {
      const done = (): void => {
        this.listeners.delete(done)
        signal.removeEventListener('abort', done)
        resolve()
      }
      this.listeners.add(done)
      signal.addEventListener('abort', done, { once: true })
    })
  }

  private bump(): void {
    this.version += 1
    for (const listener of [...this.listeners]) listener()
  }
}

/** One follow-up turn that is still running, plus the listeners that settle it. */
interface ActiveTurn {
  readonly run: ReplyRun
  readonly stop: () => void
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Owns the Coach handles follow-up conversations run on.
 */
export class FollowUpManager {
  private readonly live = new Map<string, CoachAgentHandle>()
  private readonly turns = new Map<string, ActiveTurn>()
  /** Attempts whose view left while their follow-up turn was still running. */
  private readonly releaseRequested = new Set<string>()
  private query: SessionQueryLike | undefined

  constructor(private readonly deps: FollowUpDeps) {}

  /**
   * Take the session reader mounted by the plugin row.
   *
   * Cold playback is the only thing that needs it, so the drill itself keeps
   * working when a profile has no session query: the conversation is then empty.
   * @param query - `ctx.sessionQuery`, or `undefined` when it unmounts.
   */
  attachQuery(query: SessionQueryLike | undefined): void {
    this.query = query
  }

  /**
   * Read one attempt with its stored verdict and prior follow-up conversation.
   * @param attemptId - attempt identity.
   * @returns the attempt and its follow-ups, or `null` when it is not stored.
   */
  async detail(attemptId: string): Promise<AttemptDetail | null> {
    const attempt = this.deps.store.get(attemptId)
    if (attempt === undefined) return null
    return {
      attempt,
      followUps: this.query === undefined
        ? []
        : await readFollowUpMessages(this.query, attempt.sessionId),
    }
  }

  /**
   * Stream one follow-up reply for a completed attempt.
   *
   * The turn belongs to the attempt, not to this subscriber: dropping the
   * signal only stops delivery, while `turn/end` still settles the count. That
   * is what lets the reader navigate away mid-reply without losing the
   * follow-up or its handle.
   * @param attemptId - attempt identity.
   * @param question - what the learner asked.
   * @param signal - subscriber lifetime.
   * @returns the reply's deltas, then the attempt with its bumped follow-up count.
   */
  async *send(attemptId: string, question: string, signal: AbortSignal): AsyncIterable<FollowUpStreamEvent> {
    const attempt = this.requireAttempt(attemptId)
    const text = question.trim()
    if (text === '') throw new Error(ATTEMPT_EMPTY)
    if (attempt.status !== 'completed') throw new Error(ATTEMPT_NOT_READY)
    if (this.turns.has(attemptId)) throw new Error(ATTEMPT_BUSY)
    const handle = await this.ensureHandle(attempt)
    const run = this.beginTurn(handle, attempt)
    try {
      handle.agent.followup(userMessage(buildFollowUpPrompt(text)))
    } catch (error) {
      await this.endTurn(attempt.id, run)
      throw error
    }
    while (!signal.aborted) {
      const version = run.current
      const delta = run.take()
      if (delta !== '') yield { kind: 'delta', text: delta }
      if (run.settled !== undefined) {
        yield { kind: 'settled', attempt: run.settled }
        return
      }
      if (run.failure !== undefined) {
        yield { kind: 'failed', message: run.failure }
        return
      }
      await run.wait(version, signal)
    }
  }

  /**
   * Dispose the idle Coach handle of one attempt.
   *
   * A handle in the middle of a follow-up turn is left alone: its turn owns the
   * handle until `turn/end`, and the view may navigate away mid-reply.
   * @param attemptId - attempt identity.
   */
  async release(attemptId: string): Promise<void> {
    if (this.turns.has(attemptId)) {
      this.releaseRequested.add(attemptId)
      return
    }
    await this.disposeHandle(attemptId)
  }

  /**
   * Persist one personal review note in the attempt record.
   * @param attemptId - attempt identity.
   * @param note - the note text; blank clears the stored note.
   * @returns the stored attempt.
   */
  async updateNote(attemptId: string, note: string): Promise<DrillAttempt> {
    if (note.length > MAX_ATTEMPT_NOTE_LENGTH) throw new Error(NOTE_TOO_LONG)
    const attempt = this.requireAttempt(attemptId)
    const text = note.trim()
    const updated: DrillAttempt = { ...attempt }
    if (text === '') delete updated.userNote
    else updated.userNote = text
    await this.deps.store.put(updated)
    return updated
  }

  /** Dispose every idle handle when the plugin row unloads. */
  async close(): Promise<void> {
    for (const attemptId of [...this.live.keys()]) {
      if (this.turns.has(attemptId)) continue
      await this.disposeHandle(attemptId)
    }
  }

  /** Subscribe one follow-up turn's deltas and its settlement. */
  private beginTurn(handle: CoachAgentHandle, attempt: DrillAttempt): ReplyRun {
    const run = new ReplyRun()
    const stop = watchCoachTurn(handle.agent, attempt.sessionId, {
      onDelta: text => run.push(text),
      onTurnEnd: reason => {
        void this.settle(attempt, run, reason).catch((error: unknown) => {
          this.deps.ctx.logger.error(error)
          run.fail(messageOf(error))
          void this.endTurn(attempt.id, run)
        })
      },
    })
    this.turns.set(attempt.id, { run, stop })
    return run
  }

  /** Persist one finished follow-up, or report why the turn failed. */
  private async settle(
    attempt: DrillAttempt,
    run: ReplyRun,
    reason: TurnEndReason,
  ): Promise<void> {
    try {
      if (reason.kind !== 'completed') {
        run.fail(reason.message ?? reason.kind)
        return
      }
      // Re-read first: the note may have changed while this turn streamed.
      const current = this.deps.store.get(attempt.id) ?? attempt
      const updated: DrillAttempt = {
        ...current,
        followUpCount: current.followUpCount + 1,
        lastActiveAt: new Date().toISOString(),
      }
      await this.deps.store.put(updated)
      run.finish(updated)
    } finally {
      await this.endTurn(attempt.id, run)
    }
  }

  /** Retire one turn's listeners and honour a release requested while it ran. */
  private async endTurn(attemptId: string, run: ReplyRun): Promise<void> {
    const turn = this.turns.get(attemptId)
    if (turn?.run === run) {
      this.turns.delete(attemptId)
      turn.stop()
    }
    if (this.releaseRequested.has(attemptId)) await this.disposeHandle(attemptId)
  }

  /** Dispose one live handle and forget its release request. */
  private async disposeHandle(attemptId: string): Promise<void> {
    this.releaseRequested.delete(attemptId)
    const handle = this.live.get(attemptId)
    if (handle === undefined) return
    this.live.delete(attemptId)
    await handle.dispose()
  }

  /** The attempt, or the stable error a caller can report. */
  private requireAttempt(attemptId: string): DrillAttempt {
    const attempt = this.deps.store.get(attemptId)
    if (attempt === undefined) throw new Error(ATTEMPT_UNKNOWN)
    return attempt
  }

  /** The live Coach handle, resumed from its Session the first time it is needed. */
  private async ensureHandle(attempt: DrillAttempt): Promise<CoachAgentHandle> {
    const existing = this.live.get(attempt.id)
    if (existing !== undefined) return existing
    const agents = this.agents()
    const agentOptions = coachAgentOptions(this.deps.ctx, this.deps.coach, agents, attempt.parentSessionId)
    const handle = await agents.resume({
      resumeSessionId: attempt.sessionId,
      ...agentOptions === undefined ? {} : { agentOptions },
      setup: (agentCtx) => {
        installCoachScope(agentCtx, buildCoachSystemPrompt(this.deps.coach.commentLanguage))
      },
    })
    this.live.set(attempt.id, handle)
    return handle
  }

  /** The agent registry; the plugin row refuses to load without it. */
  private agents(): CoachAgents {
    return this.deps.ctx.get('agents') as CoachAgents
  }
}
