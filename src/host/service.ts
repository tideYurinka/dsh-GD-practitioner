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
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { Config } from '../config'
import {
  ATTEMPT_FAILURE_REASONS,
  type AttemptStatus,
  type AttemptStreamEvent,
  type DrillAttempt,
  type SubmitDrillAttempt,
} from '../attempt/model'
import { loadDecks, type DeckCatalog, type DeckSource, type LoadedDeck, type LoadedScenario } from '../deck/loader'
import { toDeckList, toDeckOverview, toScenarioDetail } from '../deck/project'
import type { DeckList, DeckOverview, ScenarioDetail } from '../deck/view'
import { AttemptStore, GD_PRACTICE_DOMAIN } from './attempt-store'
import { coachSystemPrompt, COACH_SECTION_NAME, COACH_SECTION_ORDER, COACH_TOOL_ALLOW, turn1Prompt } from './coach-prompt'
import { evaluationFromCoachMarkdown, visibleCoachMarkdown } from './coach-output'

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
  handle: AgentHandle | undefined
  finishedAt: number | undefined
}

export class GdPracticeService extends TypertRemoteService {
  private catalog: Promise<DeckCatalog> | undefined
  private readonly domain: Promise<Domain<typeof GD_PRACTICE_DOMAIN>>
  private readonly attempts: Promise<AttemptStore>
  private readonly runs = new Map<string, AttemptRun>()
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
    return toDeckList(await this.ensureCatalog())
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
   * `turn/end` persists the result; an idle handle is disposed immediately.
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
    if (run === undefined) return false
    if (run.status === 'submitting') return false
    await this.disposeRun(run)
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

  private createRun(): AttemptRun {
    let finish = (): void => {}
    const terminal = new Promise<void>((resolve) => { finish = resolve })
    return {
      status: 'submitting',
      markdown: '',
      listeners: new Set(),
      terminal,
      finish,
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
    // Each registration is owned twice: by the agent scope that produced it and
    // by the plugin fiber, so unloading the plugin tears down a live Coach even
    // if its handle outlived the view. The agent-scope disposer drops the
    // plugin copy again, because otherwise every attempt would leave ~6 dead
    // effects (and their run/attempt closures) on the plugin fiber forever.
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
      text: coachSystemPrompt(this.config, deck),
      complete: true,
    }), 'gd-practitioner: coach system prompt')
    register(agentCtx.systemPrompt.suppressRuntimeContext(), 'gd-practitioner: coach runtime context')
    register(agentCtx.tools.restrict({ allow: [...COACH_TOOL_ALLOW] }), 'gd-practitioner: coach tools')
    register(agentCtx.on('agent/assistant-stream', ({ agent: subject, frame }) => {
      if (subject !== agent) return
      if (frame.type !== 'chunk' || frame.chunk.type !== 'text-delta') return
      run.markdown += frame.chunk.text
      this.publish(run, { type: 'markdown', markdown: visibleCoachMarkdown(run.markdown) })
    }), 'gd-practitioner: coach stream')
    register(agentCtx.on('agent/error', () => { void this.failRun(run, attempt) }), 'gd-practitioner: coach errors')
    register(agentCtx.on('session/event', (session, event) => {
      if (session !== agent.session || event.type !== 'turn/end') return
      const kind = event.data.reason.kind
      if (kind === 'completed' || kind === 'max-tokens') void this.completeRun(run, attempt)
      else void this.failRun(run, attempt)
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
    if (handle === undefined) return
    try {
      await handle.dispose()
    } catch (error: unknown) {
      this.ctx.logger.warn(`gd-practitioner: disposing the Coach Agent failed: ${String(error)}`)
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
