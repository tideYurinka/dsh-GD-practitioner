/**
 * Host seam for the Scenario Drill: read-only deck browsing plus the Drill
 * Attempt lifecycle, the isolated Coach Agent, and the streaming bridge.
 *
 * Business logic lives here once, behind `@Remote`; the browser and DSH Agents
 * reach the same operations (ADR-0001, ADR-0002).
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-fs'
import type { Agent, AgentHandle, AgentOptions } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import { createUserMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { SessionId, type TurnEndReason } from '@deepseek-ai/dsh-session'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { Config } from '../config'
import {
  ATTEMPT_FAILURE_REASONS,
  ATTEMPT_LIST_LIMIT,
  MAX_ATTEMPT_NOTE_CHARS,
  type AttemptDetail,
  type AttemptList,
  type AttemptStatus,
  type AttemptStreamEvent,
  type DrillAttempt,
  type FollowUpMessage,
  type FollowUpStreamEvent,
  type ListAttempts,
  type StoreEvent,
  type SubmitDrillAttempt,
} from '../attempt/model'
import { loadDecks, type DeckCatalog, type DeckSource, type LoadedDeck, type LoadedScenario } from '../deck/loader'
import { toDeckList, toDeckOverview, toScenarioDetail, toSourceExcerpt } from '../deck/project'
import type { SourceEntry } from '../deck/schemas'
import type { DeckList, DeckOverview, ScenarioDetail, SourceExcerpt } from '../deck/view'
import { AttemptStore, GD_PRACTICE_DOMAIN } from './attempt-store'
import {
  coachSystemPrompt,
  COACH_SECTION_NAME,
  COACH_SECTION_ORDER,
  COACH_TOOL_ALLOW,
  followUpSystemPrompt,
  turn1Prompt,
} from './coach-prompt'
import { evaluationFromCoachMarkdown, visibleCoachMarkdown } from './coach-output'
import { followUpMessages, type SessionLogEvent } from './follow-up-history'

/** Failure label used when the Coach Agent turn fails or never completes. */
export const COACH_ERROR = ATTEMPT_FAILURE_REASONS.coachError

/** Terminal runs stay addressable for late followers until the next submission prunes them. */
const RUN_RETENTION_MS = 10 * 60_000

declare module '@deepseek-ai/cordis' {
  interface Context {
    gdPractice: GdPracticeService
  }
}

interface AttemptRun {
  status: AttemptStatus
  markdown: string
  readonly listeners: Set<(event: AttemptStreamEvent) => void>
  readonly terminal: Promise<void>
  finish: () => void
  /** Resolves once the live handle of this run is gone, so a resume cannot race it. */
  readonly disposed: Promise<void>
  finishDispose: () => void
  handle: AgentHandle | undefined
  finishedAt: number | undefined
}

/** A resumed Coach Session kept warm between follow-up turns. */
interface FollowUpRun {
  handle: AgentHandle | undefined
  busy: boolean
  disposeWhenIdle: boolean
  /** Pushes one frame to the caller currently iterating `sendFollowUp`. */
  deliver: ((event: FollowUpStreamEvent) => void) | undefined
}

/** Read-only view of the native Session log playback needs; absent in bare Hosts. */
interface SessionLogReader {
  open(id: string, access: 'read'): Promise<{
    read(offset?: number, length?: number): Promise<{ events: readonly SessionLogEvent[] }>
    close(): Promise<void>
  }>
}

export class GdPracticeService extends TypertRemoteService {
  private catalog: Promise<DeckCatalog> | undefined
  private readonly domain: Promise<Domain<typeof GD_PRACTICE_DOMAIN>>
  private readonly attempts: Promise<AttemptStore>
  private readonly runs = new Map<string, AttemptRun>()
  private readonly followUps = new Map<string, FollowUpRun>()
  /** One in-flight resume per attempt, so two quick questions cannot wake it twice. */
  private readonly followUpOpens = new Map<string, Promise<FollowUpRun>>()
  /** One deck scoped listener per open `followStore` subscription. */
  private readonly storeFollowers = new Map<(event: StoreEvent) => void, string>()
  private cwd: Promise<string> | undefined

  /** Resolves when the attempt table is open and startup recovery finished. */
  readonly ready: Promise<void>

  constructor(
    ctx: Context,
    private readonly config: Config,
    private readonly source: DeckSource,
  ) {
    super(ctx, 'gdPractice', { namespace: 'gdPractice' })
    this.domain = ctx.storageDomain.open(GD_PRACTICE_DOMAIN)
    this.attempts = this.domain.then(async (domain) => {
      const store = new AttemptStore(domain.table('attempts'))
      await store.recoverInterrupted(new Date().toISOString())
      return store
    })
    this.ready = this.attempts.then(() => undefined)
    // A rejected open surfaces to the first caller; keep the process from
    // reporting it as unhandled while the Host is still assembling.
    this.ready.catch(() => {})
    ctx.effect(async () => {
      const domain = await this.domain
      return async () => { await domain.close() }
    }, 'gd-practitioner: attempt domain')
    // One durable write emits exactly one change, so every attempt mutation
    // (submit, completion, note, deletion, startup recovery) reaches followers
    // without the writers knowing a stream exists.
    ctx.effect(() => ctx.on('domain/changed', (change) => {
      if (change.domain !== GD_PRACTICE_DOMAIN.name || change.table !== 'attempts') return
      this.publishStore()
    }), 'gd-practitioner: attempt store changes')
  }

  /** List loadable decks; the first call scans, later calls reuse the cached scan. */
  @Remote
  async listDecks(signal: AbortSignal): Promise<DeckList> {
    signal.throwIfAborted()
    return toDeckList(await this.ensureCatalog())
  }

  /** Discard the cached scan and read the decks root again. */
  @Remote
  async reloadDecks(signal: AbortSignal): Promise<DeckList> {
    signal.throwIfAborted()
    this.catalog = undefined
    const list = toDeckList(await this.ensureCatalog())
    this.publishDecksReloaded()
    return list
  }

  /** Read the stages, scenario summaries, and warnings of one deck. */
  @Remote
  async getDeckOverview(deckId: string, signal: AbortSignal): Promise<DeckOverview> {
    signal.throwIfAborted()
    return toDeckOverview(await this.requireDeck(deckId))
  }

  /** Read one Scenario Card with resolved source tags and A4 inclusion badges. */
  @Remote
  async getScenarioDetail(deckId: string, scenarioId: string, signal: AbortSignal): Promise<ScenarioDetail> {
    signal.throwIfAborted()
    const deck = await this.requireDeck(deckId)
    return toScenarioDetail(deck, this.requireScenario(deck, scenarioId).card)
  }

  /**
   * Read the deck's bounded extract of one source catalog entry: its metadata
   * plus the Exam Outline evidence that cites its tag. A longer extract is cut
   * and flagged instead of streaming a whole preparation packet into a turn.
   *
   * @param deckId - deck holding the catalog entry.
   * @param sourceId - source catalog id.
   * @param signal - call cancellation.
   * @returns the excerpt and whether it was truncated.
   */
  @Remote
  async getSourceExcerpt(deckId: string, sourceId: string, signal: AbortSignal): Promise<SourceExcerpt> {
    signal.throwIfAborted()
    const deck = await this.requireDeck(deckId)
    return toSourceExcerpt(deck, this.requireSource(deck, sourceId))
  }

  /**
   * Read one deck's recent Drill Attempts, newest first. Bounded so a long
   * history can never flood a browser tab or an Agent turn.
   *
   * @param input - deck id and an optional row bound.
   * @param signal - call cancellation.
   * @returns the bounded page.
   */
  @Remote
  async listAttempts(input: ListAttempts, signal: AbortSignal): Promise<AttemptList> {
    signal.throwIfAborted()
    const store = await this.attempts
    return { attempts: store.list(input.deckId, input.limit ?? ATTEMPT_LIST_LIMIT) }
  }

  /**
   * Persist one submitted Drill Attempt as `submitting` and hand its evaluation
   * to a dedicated subagent-origin Session.
   *
   * @param input - transcript, timing metrics, and interruption facts from the drill loop.
   * @param signal - call cancellation; it does not cancel the evaluation.
   * @returns the persisted attempt while its Coach Agent turn starts.
   */
  @Remote
  async submitDrillAttempt(input: SubmitDrillAttempt, signal: AbortSignal): Promise<DrillAttempt> {
    signal.throwIfAborted()
    const store = await this.attempts
    const deck = await this.requireDeck(input.deckId)
    const scenario = this.requireScenario(deck, input.scenarioId)
    const now = new Date().toISOString()
    const attempt: DrillAttempt = {
      id: crypto.randomUUID(),
      deckId: input.deckId,
      scenarioId: input.scenarioId,
      parentSessionId: input.parentSessionId,
      scenarioSnapshot: {
        title: scenario.card.title,
        stage: scenario.card.stage,
        latestTurnSpeaker: scenario.card.latestTurn.speaker,
        latestTurnText: scenario.card.latestTurn.text,
        latestTurnRevealedText: input.interruptedEarly ? input.latestTurnRevealedText : scenario.card.latestTurn.text,
        interruptedEarly: input.interruptedEarly,
      },
      status: 'submitting',
      createdAt: now,
      lastActiveAt: now,
      ...input.comprehensionTimeMs === undefined ? {} : { comprehensionTimeMs: input.comprehensionTimeMs },
      waitTimeMs: input.waitTimeMs,
      speakingTimeMs: input.speakingTimeMs,
      inputMode: input.inputMode,
      ...input.rawTranscript === undefined ? {} : { rawTranscript: input.rawTranscript },
      editedTranscript: input.editedTranscript,
      sessionId: SessionId(crypto.randomUUID()),
      followUpCount: 0,
    }
    await store.put(attempt)
    this.startAttempt(attempt, deck)
    return attempt
  }

  /**
   * Re-run a failed attempt's Coach Agent turn with its saved transcript and
   * timing metrics; the immutable scenario snapshot and the identity of the
   * attempt itself are preserved.
   *
   * @param attemptId - failed attempt to retry.
   * @param signal - call cancellation; it does not cancel the evaluation.
   * @returns the attempt restored to `submitting`.
   */
  @Remote
  async retryDrillAttempt(attemptId: string, signal: AbortSignal): Promise<DrillAttempt> {
    signal.throwIfAborted()
    const store = await this.attempts
    const current = store.get(attemptId)
    if (current === undefined) throw attemptNotFound(attemptId)
    if (current.status !== 'failed') {
      throw new RemoteError(
        'gd-practice/attempt-not-retryable',
        `attempt "${attemptId}" is ${current.status}, not failed`,
        { attemptId, status: current.status },
      )
    }
    const deck = await this.requireDeck(current.deckId)
    this.requireScenario(deck, current.scenarioId)
    const next: DrillAttempt = {
      ...current,
      status: 'submitting',
      failureReason: undefined,
      sessionId: SessionId(crypto.randomUUID()),
      lastActiveAt: new Date().toISOString(),
    }
    await store.put(next)
    this.startAttempt(next, deck)
    return next
  }

  /**
   * Stop following one attempt. While its Coach Agent turn is still running the
   * evaluation is left untouched and the live handle is disposed as soon as
   * `turn/end` persists the result; an idle handle — including a resumed
   * follow-up Session — is disposed immediately.
   *
   * @param attemptId - attempt whose live handle should be released.
   * @param signal - call cancellation.
   * @returns whether a live handle was disposed right away.
   */
  @Remote
  async releaseAttemptHandle(attemptId: string, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted()
    await this.attempts
    const run = this.runs.get(attemptId)
    if (run !== undefined) {
      if (run.status === 'submitting') return false
      await this.disposeRun(run)
    }
    const followUp = this.followUps.get(attemptId)
    if (followUp === undefined) return run !== undefined
    if (followUp.busy) {
      // The answer is mid-flight; drop the handle once the turn ends rather
      // than aborting an answer the student already asked for.
      followUp.disposeWhenIdle = true
      return false
    }
    this.followUps.delete(attemptId)
    await this.disposeFollowUpRun(followUp)
    return true
  }

  /**
   * Cold-read one attempt plus the follow-up exchanges kept in its native
   * Session log. No Agent is resumed: the stored evaluation snapshot and the
   * persisted transcript are enough to replay the attempt.
   *
   * @param attemptId - attempt to replay.
   * @param signal - call cancellation.
   * @returns the durable record and its Session follow-up history.
   */
  @Remote
  async getAttemptDetail(attemptId: string, signal: AbortSignal): Promise<AttemptDetail> {
    signal.throwIfAborted()
    const store = await this.attempts
    const attempt = store.get(attemptId)
    if (attempt === undefined) throw attemptNotFound(attemptId)
    const followUps = await this.readFollowUps(attempt.sessionId)
    signal.throwIfAborted()
    return { attempt, followUps }
  }

  /**
   * Ask one follow-up question about a finished attempt. The attempt's Coach
   * Session is resumed lazily on the first question, the answer streams as
   * short ready-to-speak chunks, and the locked Turn 1 evaluation is never
   * rewritten — including when the model appends stray JSON.
   *
   * @param attemptId - attempt the question belongs to.
   * @param text - the student's question, in either language.
   * @param signal - cancellation of this subscription; the turn keeps running.
   * @yields answer deltas followed by the updated attempt or a failure frame.
   */
  @Remote({ mode: 'stream' })
  async *sendFollowUp(
    attemptId: string,
    text: string,
    signal: AbortSignal,
  ): AsyncIterable<FollowUpStreamEvent> {
    const store = await this.attempts
    signal.throwIfAborted()
    const attempt = store.get(attemptId)
    if (attempt === undefined) throw attemptNotFound(attemptId)
    const question = text.trim()
    if (question === '') {
      throw new RemoteError('gd-practice/follow-up-empty', 'a follow-up question cannot be empty', { attemptId })
    }
    if (attempt.status === 'submitting') throw attemptBusy(attemptId)
    const existing = this.followUps.get(attemptId)
    if (existing?.busy === true) throw attemptBusy(attemptId)

    const run = existing ?? await this.openFollowUpOnce(attempt)
    if (run.busy) throw attemptBusy(attemptId)
    run.busy = true
    run.disposeWhenIdle = false

    const queue: FollowUpStreamEvent[] = []
    let wake: (() => void) | undefined
    let closed = false
    const deliver = (event: FollowUpStreamEvent): void => {
      queue.push(event)
      wake?.()
      wake = undefined
    }
    const abort = (): void => {
      closed = true
      wake?.()
      wake = undefined
    }
    run.deliver = deliver
    signal.addEventListener('abort', abort, { once: true })
    try {
      const agent = run.handle?.agent
      if (agent === undefined) throw new Error('the resumed Coach handle is gone')
      agent.followup(createUserMessage({ content: [{ type: 'text', text: question }], source: { kind: 'user' } }))
      while (true) {
        while (queue.length > 0) {
          const next = queue.shift()
          if (next !== undefined) yield next
        }
        if (closed || !run.busy) break
        await new Promise<void>((resolve) => {
          wake = resolve
          // Abort or completion may have landed between the check and here.
          if (closed || !run.busy) resolve()
        })
      }
    } finally {
      signal.removeEventListener('abort', abort)
      if (run.deliver === deliver) run.deliver = undefined
      // Walking away never aborts the answer: the Host lets the turn finish,
      // persists the history, and only then lets go of the handle.
      if (closed) {
        run.disposeWhenIdle = true
        await this.retireFollowUpRun(attemptId, run)
      }
    }
  }

  /**
   * Persist the student's personal review note on one attempt. The note lives
   * purely in the storage domain, never in the deck YAML, and a Coach Agent may
   * annotate only the attempt it is coaching.
   *
   * @param attemptId - attempt to annotate.
   * @param note - note body; an empty note clears it.
   * @param signal - call cancellation.
   * @returns the updated attempt.
   */
  @Remote
  async updateAttemptNote(attemptId: string, note: string, signal: AbortSignal): Promise<DrillAttempt> {
    return this.writeAttemptNote(this.ctx.agents.currentInitiator(), attemptId, note, signal)
  }

  /**
   * Persist one review note for an explicit caller. The browser faces this
   * through {@link updateAttemptNote} with the ambient initiator; the
   * `gd_practice` tool passes the Agent the execution itself names, so the
   * Coach scope holds even when no initiator boundary surrounds the call.
   *
   * @param caller - the writing Agent, or undefined for a browser caller.
   * @param attemptId - attempt to annotate.
   * @param note - note body; an empty note clears it.
   * @param signal - call cancellation.
   * @returns the updated attempt.
   */
  async writeAttemptNote(
    caller: Agent | undefined,
    attemptId: string,
    note: string,
    signal: AbortSignal,
  ): Promise<DrillAttempt> {
    signal.throwIfAborted()
    const store = await this.attempts
    const attempt = store.get(attemptId)
    if (attempt === undefined) throw attemptNotFound(attemptId)
    if (note.length > MAX_ATTEMPT_NOTE_CHARS) {
      throw new RemoteError(
        'gd-practice/note-too-long',
        `a review note is limited to ${MAX_ATTEMPT_NOTE_CHARS} characters`,
        { attemptId, maxChars: MAX_ATTEMPT_NOTE_CHARS },
      )
    }
    this.requireNotePermission(store, attemptId, caller)
    return store.update(attemptId, (current) => {
      const next: DrillAttempt = { ...current }
      if (note.trim() === '') delete next.userNote
      else next.userNote = note
      return next
    })
  }

  /**
   * Refuse a note write from a Coach Agent that belongs to a different attempt.
   * An outer host Agent annotates freely, and a browser caller has no initiator.
   */
  private requireNotePermission(
    store: AttemptStore,
    attemptId: string,
    caller: Agent | undefined,
  ): void {
    if (caller === undefined) return
    const coached = store.ownedBy(caller.session.id)
    if (coached === undefined || coached === attemptId) return
    throw new RemoteError(
      'gd-practice/note-forbidden',
      'a Coach Agent may only annotate the attempt it is coaching',
      { attemptId, coachAttemptId: coached },
    )
  }

  /** Read a stored Session's follow-up history; a missing log is simply empty. */
  private async readFollowUps(sessionId: string): Promise<FollowUpMessage[]> {
    // The native Session log is owned by another plugin, so a bare Host may not
    // expose the service at all; playback must still work from the record.
    const persistence = this.ctx.get('sessionPersistence') as SessionLogReader | undefined
    if (persistence === undefined) return []
    try {
      const handle = await persistence.open(sessionId, 'read')
      try {
        const { events } = await handle.read()
        return followUpMessages(events)
      } finally {
        await handle.close().catch(() => {})
      }
    } catch (error: unknown) {
      // The durable record is the source of truth for playback; historical
      // attempts must stay readable even after their Session log is pruned.
      this.ctx.logger.warn(`gd-practitioner: reading a Session log failed: ${String(error)}`)
      return []
    }
  }

  /** Share one resume between concurrent first questions on the same attempt. */
  private openFollowUpOnce(attempt: DrillAttempt): Promise<FollowUpRun> {
    const pending = this.followUpOpens.get(attempt.id)
    if (pending !== undefined) return pending
    const opening = this.openFollowUp(attempt).finally(() => { this.followUpOpens.delete(attempt.id) })
    this.followUpOpens.set(attempt.id, opening)
    return opening
  }

  /** Wake the attempt's Coach Session on the first follow-up, never earlier. */
  private async openFollowUp(attempt: DrillAttempt): Promise<FollowUpRun> {
    const run = this.runs.get(attempt.id)
    if (run !== undefined) {
      // A live Turn 1 handle owns the same Session id; resume must wait for it.
      await run.terminal
      await run.disposed
    }
    const followUp: FollowUpRun = {
      handle: undefined,
      busy: false,
      disposeWhenIdle: false,
      deliver: undefined,
    }
    const handle = await this.ctx.agents.resume({
      resumeSessionId: attempt.sessionId as SessionId,
      agentOptions: this.coachAgentOptions(attempt.parentSessionId),
      setup: (agentCtx: Context, agent: Agent) => { this.composeFollowUp(agentCtx, agent, attempt, followUp) },
    })
    followUp.handle = handle
    this.followUps.set(attempt.id, followUp)
    return followUp
  }

  private composeFollowUp(
    agentCtx: Context,
    agent: Agent,
    attempt: DrillAttempt,
    followUp: FollowUpRun,
  ): void {
    this.composeCoachWorld(agentCtx, agent, {
      systemPrompt: followUpSystemPrompt(this.config),
      onText: (text) => { followUp.deliver?.({ type: 'delta', text }) },
      onTurnEnd: (kind) => { void this.finishFollowUp(attempt.id, followUp, kind) },
      onError: () => { void this.finishFollowUp(attempt.id, followUp, 'error') },
    })
  }

  /**
   * Close one follow-up turn: persist the counter and activity timestamp, then
   * hand the caller its terminal frame. The stored Turn 1 evaluation is left
   * byte-for-byte untouched, so trailing model JSON cannot rescore the attempt.
   */
  private async finishFollowUp(
    attemptId: string,
    followUp: FollowUpRun,
    reason: TurnEndReason['kind'],
  ): Promise<void> {
    if (!followUp.busy) return
    const kind = reason === 'completed' || reason === 'max-tokens' ? 'completed' : 'failed'
    const now = new Date().toISOString()
    const store = await this.attempts
    let updated: DrillAttempt | undefined
    try {
      updated = await store.update(attemptId, (current) => kind === 'completed'
        ? { ...current, followUpCount: current.followUpCount + 1, lastActiveAt: now }
        : { ...current, lastActiveAt: now })
    } catch (error: unknown) {
      this.ctx.logger.warn(`gd-practitioner: persisting a follow-up turn failed: ${String(error)}`)
    }
    if (kind === 'completed' && updated !== undefined) {
      followUp.deliver?.({ type: 'attempt', attempt: updated })
    } else if (kind === 'failed') {
      followUp.deliver?.({ type: 'failure', message: COACH_ERROR })
    }
    followUp.busy = false
    await this.retireFollowUpRun(attemptId, followUp)
  }

  /**
   * An answered follow-up keeps its handle warm so the next question is instant;
   * leaving the card calls `releaseAttemptHandle`, which marks it for disposal
   * here so no idle Coach survives the view.
   */
  private async retireFollowUpRun(attemptId: string, followUp: FollowUpRun): Promise<void> {
    if (followUp.busy || !followUp.disposeWhenIdle) return
    if (this.followUps.get(attemptId) === followUp) this.followUps.delete(attemptId)
    await this.disposeFollowUpRun(followUp)
  }

  private async disposeFollowUpRun(followUp: FollowUpRun): Promise<void> {
    const handle = followUp.handle
    followUp.handle = undefined
    if (handle === undefined) return
    try {
      await handle.dispose()
    } catch (error: unknown) {
      this.ctx.logger.warn(`gd-practitioner: disposing a follow-up Coach failed: ${String(error)}`)
    }
  }

  /**
   * Delete one Drill Attempt for the user. Any live Coach Agent handle is
   * disposed first and only the `storageDomain` record is removed: the native
   * Session log stays intact, so the record can never be resurrected by a
   * `turn/end` that lands after the delete.
   *
   * @param attemptId - attempt to remove.
   * @param signal - call cancellation.
   * @returns `true` once the record is gone.
   */
  @Remote
  async deleteDrillAttempt(attemptId: string, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted()
    const store = await this.attempts
    const current = store.get(attemptId)
    if (current === undefined) throw attemptNotFound(attemptId)
    const run = this.runs.get(attemptId)
    if (run !== undefined) {
      // A tab still watching this attempt needs a terminal frame, or it would
      // sit on "reviewing" forever once the record is gone. Retiring the run
      // first also stops a late `turn/end` from re-persisting a deleted row.
      run.status = 'failed'
      this.publish(run, {
        type: 'attempt',
        attempt: {
          ...current,
          status: 'failed',
          failureReason: ATTEMPT_FAILURE_REASONS.deleted,
          lastActiveAt: new Date().toISOString(),
        },
      })
      run.finish()
      await this.disposeRun(run)
      this.runs.delete(attemptId)
    }
    await store.remove(attemptId)
    return true
  }

  /**
   * Stream one attempt's live review Markdown and terminal snapshot. The
   * trailing JSON block is stripped from every published Markdown frame, and a
   * late subscriber receives the accumulated review before live deltas.
   *
   * @param attemptId - attempt to follow.
   * @param signal - cancellation of this subscription only; the evaluation keeps running.
   * @yields attempt snapshots and review Markdown accumulated so far.
   */
  @Remote({ mode: 'stream' })
  async *followAttemptStream(attemptId: string, signal: AbortSignal): AsyncIterable<AttemptStreamEvent> {
    const store = await this.attempts
    signal.throwIfAborted()
    const run = this.runs.get(attemptId)
    if (run === undefined) {
      const attempt = store.get(attemptId)
      if (attempt === undefined) throw attemptNotFound(attemptId)
      yield { type: 'attempt', attempt }
      return
    }

    const queue: AttemptStreamEvent[] = []
    let wake: (() => void) | undefined
    let closed = false
    const listener = (event: AttemptStreamEvent): void => {
      queue.push(event)
      wake?.()
      wake = undefined
    }
    const abort = (): void => {
      closed = true
      wake?.()
      wake = undefined
    }
    run.listeners.add(listener)
    signal.addEventListener('abort', abort, { once: true })
    try {
      const snapshot = store.get(attemptId)
      if (snapshot !== undefined) yield { type: 'attempt', attempt: snapshot }
      if (run.markdown !== '') yield { type: 'markdown', markdown: visibleCoachMarkdown(run.markdown) }
      while (!closed) {
        while (queue.length > 0) {
          const next = queue.shift()
          if (next !== undefined) yield next
        }
        if (closed || run.status !== 'submitting') break
        await new Promise<void>((resolve) => { wake = resolve })
      }
    } finally {
      run.listeners.delete(listener)
      signal.removeEventListener('abort', abort)
    }
  }

  /**
   * Keep one browser tab or outer host session in step with a deck: every
   * attempt mutation pushes a fresh bounded page, and every deck reload pushes
   * a hint to re-read the deck itself. The first frame is the current page, so
   * a subscriber that joins mid-flight never renders stale history.
   *
   * @param deckId - deck whose attempts are followed.
   * @param signal - cancellation of this subscription only.
   * @yields the current attempt page, then one frame per change.
   */
  @Remote({ mode: 'stream' })
  async *followStore(deckId: string, signal: AbortSignal): AsyncIterable<StoreEvent> {
    const store = await this.attempts
    signal.throwIfAborted()
    const queue: StoreEvent[] = []
    let wake: (() => void) | undefined
    let closed = false
    const listener = (event: StoreEvent): void => {
      queue.push(event)
      wake?.()
      wake = undefined
    }
    const abort = (): void => {
      closed = true
      wake?.()
      wake = undefined
    }
    this.storeFollowers.set(listener, deckId)
    signal.addEventListener('abort', abort, { once: true })
    try {
      yield { type: 'attempts', attempts: store.list(deckId, ATTEMPT_LIST_LIMIT) }
      while (!closed) {
        while (queue.length > 0) {
          const next = queue.shift()
          if (next !== undefined) yield next
        }
        if (closed) break
        await new Promise<void>((resolve) => { wake = resolve })
      }
    } finally {
      this.storeFollowers.delete(listener)
      signal.removeEventListener('abort', abort)
    }
  }

  /** Push a fresh attempt page to every follower; snapshots make coalescing safe. */
  private publishStore(): void {
    if (this.storeFollowers.size === 0) return
    void (async () => {
      try {
        const store = await this.attempts
        for (const [listener, deckId] of [...this.storeFollowers]) {
          listener({ type: 'attempts', attempts: store.list(deckId, ATTEMPT_LIST_LIMIT) })
        }
      } catch (error: unknown) {
        this.ctx.logger.warn(`gd-practitioner: publishing the attempt store failed: ${String(error)}`)
      }
    })()
  }

  private publishDecksReloaded(): void {
    for (const listener of [...this.storeFollowers.keys()]) listener({ type: 'decks-reloaded' })
  }

  private createRun(): AttemptRun {
    let finish = (): void => {}
    let finishDispose = (): void => {}
    const terminal = new Promise<void>((resolve) => { finish = resolve })
    const disposed = new Promise<void>((resolve) => { finishDispose = resolve })
    return {
      status: 'submitting',
      markdown: '',
      listeners: new Set(),
      terminal,
      finish,
      disposed,
      finishDispose,
      handle: undefined,
      finishedAt: undefined,
    }
  }

  private startAttempt(attempt: DrillAttempt, deck: LoadedDeck): AttemptRun {
    this.pruneRuns()
    const run = this.createRun()
    this.runs.set(attempt.id, run)
    void this.evaluate(run, attempt, deck)
    return run
  }

  private async evaluate(run: AttemptRun, attempt: DrillAttempt, deck: LoadedDeck): Promise<void> {
    try {
      const handle = await this.ctx.agents.create({
        sessionId: attempt.sessionId as SessionId,
        meta: {
          cwd: await this.workspaceRoot(),
          parentSession: attempt.parentSessionId as SessionId,
          origin: 'subagent',
        },
        // Only an explicitly configured Coach route overrides inheritance.
        agentOptions: this.coachAgentOptions(attempt.parentSessionId),
        setup: (agentCtx, agent) => { this.composeCoach(agentCtx, agent, run, attempt, deck) },
      })
      run.handle = handle
      if (run.status !== 'submitting') return
      const prompt: readonly ContentBlock[] = [{ type: 'text', text: turn1Prompt(deck, attempt) }]
      handle.agent.followup(createUserMessage({ content: prompt, source: { kind: 'user' } }))
      await run.terminal
    } catch (error: unknown) {
      this.ctx.logger.warn(`gd-practitioner: Coach Agent run failed: ${String(error)}`)
      await this.failRun(run, attempt)
    } finally {
      // The evaluation is durable at this point and follow-ups resume lazily,
      // so an idle live handle would only leak — including one whose run was
      // already failed while `create` was still resolving.
      await this.disposeRun(run)
    }
  }

  private composeCoach(
    agentCtx: Context,
    agent: Agent,
    run: AttemptRun,
    attempt: DrillAttempt,
    deck: LoadedDeck,
  ): void {
    this.composeCoachWorld(agentCtx, agent, {
      systemPrompt: coachSystemPrompt(this.config, deck),
      onText: (text) => {
        run.markdown += text
        this.publish(run, { type: 'markdown', markdown: visibleCoachMarkdown(run.markdown) })
      },
      onTurnEnd: (kind) => {
        if (kind === 'completed' || kind === 'max-tokens') void this.completeRun(run, attempt)
        else void this.failRun(run, attempt)
      },
      onError: () => { void this.failRun(run, attempt) },
    })
  }

  /**
   * Register the world every Coach Agent turn shares: the complete system
   * prompt, suppressed runtime context, the restricted tool surface, and the
   * stream/error/turn-end wiring.
   *
   * Each registration is owned twice: by the agent scope that produced it and
   * by the plugin fiber, so unloading the plugin tears down a live Coach even
   * if its handle outlived the view. The agent-scope disposer drops the plugin
   * copy again, because otherwise every attempt would leave dead effects (and
   * their closures) on the plugin fiber forever.
   */
  private composeCoachWorld(
    agentCtx: Context,
    agent: Agent,
    world: {
      systemPrompt: string
      onText: (text: string) => void
      onTurnEnd: (kind: TurnEndReason['kind']) => void
      onError: () => void
    },
  ): void {
    const owned: Array<() => void> = []
    const register = (dispose: () => void, label: string): void => {
      owned.push(this.ctx.effect(() => dispose, label))
    }
    agentCtx.effect(() => () => {
      for (const release of owned.splice(0)) release()
    }, 'gd-practitioner: coach registrations')
    register(agentCtx.systemPrompt.section({
      name: COACH_SECTION_NAME,
      order: COACH_SECTION_ORDER,
      text: world.systemPrompt,
      complete: true,
    }), 'gd-practitioner: coach system prompt')
    register(agentCtx.systemPrompt.suppressRuntimeContext(), 'gd-practitioner: coach runtime context')
    register(agentCtx.tools.restrict({ allow: [...COACH_TOOL_ALLOW] }), 'gd-practitioner: coach tools')
    register(agentCtx.on('agent/assistant-stream', ({ agent: subject, frame }) => {
      if (subject !== agent) return
      if (frame.type !== 'chunk' || frame.chunk.type !== 'text-delta') return
      world.onText(frame.chunk.text)
    }), 'gd-practitioner: coach stream')
    register(agentCtx.on('agent/error', () => { world.onError() }), 'gd-practitioner: coach errors')
    register(agentCtx.on('session/event', (session, event) => {
      if (session !== agent.session || event.type !== 'turn/end') return
      world.onTurnEnd(event.data.reason.kind)
    }), 'gd-practitioner: coach turn end')
  }

  private async completeRun(run: AttemptRun, attempt: DrillAttempt): Promise<void> {
    if (run.status !== 'submitting') return
    run.status = 'completed'
    const evaluation = evaluationFromCoachMarkdown(run.markdown)
    const store = await this.attempts
    let updated: DrillAttempt
    try {
      updated = await store.update(attempt.id, current => ({
        ...current,
        status: 'completed',
        failureReason: undefined,
        evaluation,
        lastActiveAt: new Date().toISOString(),
      }))
    } catch (error: unknown) {
      this.ctx.logger.warn(`gd-practitioner: persisting a completed attempt failed: ${String(error)}`)
      run.status = 'submitting'
      await this.failRun(run, attempt)
      return
    }
    run.finishedAt = Date.now()
    this.publish(run, { type: 'attempt', attempt: updated })
    run.finish()
  }

  private async failRun(run: AttemptRun, attempt: DrillAttempt): Promise<void> {
    if (run.status !== 'submitting') return
    run.status = 'failed'
    const store = await this.attempts
    let updated: DrillAttempt | undefined
    try {
      updated = await store.update(attempt.id, current => ({
        ...current,
        status: 'failed',
        failureReason: COACH_ERROR,
        lastActiveAt: new Date().toISOString(),
      }))
    } catch (error: unknown) {
      this.ctx.logger.warn(`gd-practitioner: persisting a failed attempt failed: ${String(error)}`)
    }
    run.finishedAt = Date.now()
    if (updated !== undefined) this.publish(run, { type: 'attempt', attempt: updated })
    run.finish()
  }

  private publish(run: AttemptRun, event: AttemptStreamEvent): void {
    for (const listener of [...run.listeners]) {
      try {
        listener(event)
      } catch (error: unknown) {
        this.ctx.logger.warn(`gd-practitioner: attempt stream listener failed: ${String(error)}`)
      }
    }
  }

  private async disposeRun(run: AttemptRun): Promise<void> {
    const handle = run.handle
    run.handle = undefined
    try {
      if (handle !== undefined) await handle.dispose()
    } catch (error: unknown) {
      this.ctx.logger.warn(`gd-practitioner: disposing the Coach Agent failed: ${String(error)}`)
    } finally {
      run.finishDispose()
    }
  }

  private pruneRuns(): void {
    const cutoff = Date.now() - RUN_RETENTION_MS
    for (const [id, run] of this.runs) {
      if (run.status === 'submitting' || run.finishedAt === undefined || run.finishedAt > cutoff) continue
      this.runs.delete(id)
    }
  }

  private coachAgentOptions(parentSessionId: string): AgentOptions {
    const configured = this.config.coachModel
    if (configured !== undefined) {
      return {
        provider: configured.provider,
        model: configured.model,
        ...configured.reasoningEffort === undefined ? {} : { reasoningEffort: ReasoningEffortId(configured.reasoningEffort) },
        ...configured.maxTokens === undefined ? {} : { maxTokens: configured.maxTokens },
      }
    }
    const parent = this.ctx.agents.get(parentSessionId as SessionId)
    if (parent !== undefined) {
      const request = parent.session.requestHeader()?.config
      if (request === undefined) return { ...parent.options }
      return {
        ...parent.options,
        provider: request.provider,
        model: request.model,
        ...request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort },
      }
    }
    const fallback = this.ctx.get('agentDefaultModel')
    return fallback === undefined ? {} : fallback.currentSelection()
  }

  private async workspaceRoot(): Promise<string> {
    this.cwd ??= this.ctx.fs.resolve('.').then(target => target.displayPath)
    return this.cwd
  }

  private ensureCatalog(): Promise<DeckCatalog> {
    if (this.catalog === undefined) {
      this.catalog = loadDecks(this.source, this.config.decksRoot).catch((error: unknown) => {
        this.catalog = undefined
        throw error
      })
    }
    return this.catalog
  }

  private async requireDeck(deckId: string): Promise<LoadedDeck> {
    const catalog = await this.ensureCatalog()
    const deck = catalog.decks.find(candidate => candidate.meta.id === deckId)
    if (deck === undefined) {
      throw new RemoteError('gd-practice/deck-not-found', `deck "${deckId}" is not loaded`, { deckId })
    }
    return deck
  }

  private requireSource(deck: LoadedDeck, sourceId: string): SourceEntry {
    const entry = deck.meta.sourceCatalog.find(candidate => candidate.id === sourceId)
    if (entry === undefined) {
      throw new RemoteError(
        'gd-practice/source-not-found',
        `source "${sourceId}" is not in deck "${deck.meta.id}"`,
        { deckId: deck.meta.id, sourceId },
      )
    }
    return entry
  }

  private requireScenario(deck: LoadedDeck, scenarioId: string): LoadedScenario {
    const scenario = deck.scenarios.find(loaded => loaded.card.id === scenarioId)
    if (scenario === undefined) {
      throw new RemoteError(
        'gd-practice/scenario-not-found',
        `scenario "${scenarioId}" is not in deck "${deck.meta.id}"`,
        { deckId: deck.meta.id, scenarioId },
      )
    }
    return scenario
  }
}

function attemptNotFound(attemptId: string): RemoteError {
  return new RemoteError('gd-practice/attempt-not-found', `attempt "${attemptId}" is not stored`, { attemptId })
}

function attemptBusy(attemptId: string): RemoteError {
  return new RemoteError(
    'gd-practice/attempt-busy',
    `attempt "${attemptId}" already has a follow-up turn in flight`,
    { attemptId },
  )
}
