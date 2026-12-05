/**
 * Turn 1 evaluation: one dedicated subagent-origin Coach Session per Drill
 * Attempt (ADR-0002), its streamed review, and the durable transition from
 * `submitting` to `completed` or `failed`.
 *
 * The Host owns the stream, not the view: a reader who switches cards mid-review
 * only loses their subscription, never the evaluation. The turn is committed to
 * storage on `turn/end`, and the Agent handle is disposed immediately afterwards
 * so idle Coach Sessions never accumulate.
 */
import { randomUUID } from 'node:crypto'

import type { Context } from '@deepseek-ai/cordis'

import type {
  AttemptStreamEvent,
  DrillAttempt,
  DrillAttemptSnapshot,
  DrillSubmissionInput,
  ScenarioDetail,
} from '../shared/contract.js'
import { messageOf } from '../shared/error-text.js'
import type { AttemptStore } from './attempt-store.js'
import { ChangeSignal } from './change-signal.js'
import type { CoachConfig } from './coach-config.js'
import { buildCoachSystemPrompt, buildTurnOnePrompt, type ReviewSubject } from './prompt.js'
import { parseEvaluation, splitReview } from './review-text.js'
import type { ScenarioDeck } from './schemas.js'

/** Tools the Coach Agent may call: the plugin's own read/note surface. */
const COACH_TOOLS = ['gd_practice'] as const
/** Why a review never reached storage. */
const SETTLE_FAILED = 'settle_failed'

/** One text block of a model-facing message. */
interface CoachMessageContent {
  readonly type: 'text'
  readonly text: string
}

/** One identified user-role message, as an Agent inbox accepts it. */
export interface CoachUserMessage {
  readonly id: string
  readonly role: 'user'
  readonly content: readonly CoachMessageContent[]
  readonly source: { readonly kind: 'user' }
}

/** One transient assistant-stream publication the review subscribes to. */
export interface AssistantStreamPayload {
  readonly agent: { readonly id: string }
  readonly frame:
    | { readonly type: 'start' | 'end' }
    | { readonly type: 'chunk'; readonly chunk: { readonly type: string; readonly text?: string } }
}

/** One Session event the review subscribes to. */
export interface CoachSessionEvent {
  readonly type: string
  readonly data?: unknown
}

/** The agent-scoped context surface the runner subscribes to. */
export interface CoachAgentContext {
  on(event: 'agent/assistant-stream', listener: (payload: AssistantStreamPayload) => void): () => void
  on(event: 'session/event', listener: (session: { readonly id: string }, event: CoachSessionEvent) => void): () => void
}

/** The live Coach Agent the runner drives. */
export interface CoachAgent {
  readonly id: string
  readonly ctx: CoachAgentContext
  followup(message: CoachUserMessage): void
}

/** An owned Coach Agent plus its teardown capability. */
export interface CoachAgentHandle {
  readonly agent: CoachAgent
  dispose(): Promise<void>
}

/** Association name of the Coach Agent's complete system prompt. */
export const COACH_PROMPT_SECTION = 'gd-coach'

/** The agent-scoped services a Coach Session is composed from. */
export interface CoachSetupContext {
  readonly systemPrompt: {
    section(section: {
      name: string
      order: number
      text: string
      complete?: boolean
    }): () => void
    suppressRuntimeContext(): () => void
  }
  readonly tools: {
    get(name: string): unknown
    restrict(filter: { allow?: readonly string[]; deny?: readonly string[] }): () => void
  }
  /**
   * The agent-scope effect that owns the registrations above. Optional so a
   * scope stand-in without the Cordis surface can still compose the setup.
   */
  effect?(effect: () => () => void, label: string): unknown
}

/** Options of one Coach Session creation. */
export interface CoachCreateOptions {
  sessionId: string
  meta: { cwd?: string; parentSession?: string; origin: 'subagent' }
  agentOptions?: { provider?: string; model?: string; reasoningEffort?: string; maxTokens?: number }
  setup(agentCtx: CoachSetupContext, agent: CoachAgent): void
}

/** Per-agent model options, as the registry exposes them. */
export interface CoachAgentOptions {
  readonly provider?: string
  readonly model?: string
  readonly reasoningEffort?: string
  readonly maxTokens?: number
}

/** Options of one Coach Session resume. */
export interface CoachResumeOptions {
  resumeSessionId: string
  agentOptions?: { provider?: string; model?: string; reasoningEffort?: string; maxTokens?: number }
  setup(agentCtx: CoachSetupContext, agent: CoachAgent): void
}

/** The `ctx.agents` registry facet the runner creates and resumes Sessions with. */
export interface CoachAgents {
  create(options: CoachCreateOptions): Promise<CoachAgentHandle>
  /** Wake a persisted Coach Session; used only when a follow-up actually starts one. */
  resume(options: CoachResumeOptions): Promise<CoachAgentHandle>
  /** Live Agent lookup, used to inherit the submitting Session's route. */
  get(sessionId: string): { readonly options: CoachAgentOptions } | undefined
}

/** The `ctx.agentDefaultModel` facet the Coach inherits its route from. */
export interface AgentDefaultModel {
  currentSelection(): { provider: string; model: string; reasoningEffort?: string }
}

/** The `ctx.workingDirectory` facet supplying the Coach Session's directory. */
export interface WorkingDirectoryFacts {
  readonly defaultDirectory: string
}

/** One Scenario Card together with the deck it was read from. */
export interface LoadedScenario {
  deck: ScenarioDeck
  detail: ScenarioDetail
  stageLabel: string | undefined
}

/** Everything the runner needs from its plugin row. */
export interface AttemptRunnerDeps {
  /** Plugin context: owns the Coach Session handles and their scoped registrations. */
  ctx: Context
  store: AttemptStore
  /** Resolves a Scenario Card against the decks currently loaded. */
  scenario(deckId: string, scenarioId: string): LoadedScenario | undefined
  coach: CoachConfig
}

/** Live review state of one attempt: the text so far plus its subscribers. */
class ReviewRun {
  private accumulated = ''
  private readonly changes = new ChangeSignal()
  settled: DrillAttempt | undefined
  visible = ''
  cancelled = false

  /** The change counter a waiter compares against to avoid a missed update. */
  get current(): number {
    return this.changes.current
  }

  /** The raw reply accumulated so far, structured block included. */
  get rawText(): string {
    return this.accumulated
  }

  /** Append one streamed delta and recompute the visible markdown. */
  push(delta: string): void {
    this.accumulated += delta
    this.visible = splitReview(this.accumulated).markdown
    this.bump()
  }

  /** Mark the review settled and wake every subscriber. */
  finish(attempt: DrillAttempt): void {
    this.settled = attempt
    this.bump()
  }

  /** Stop the review because its attempt was deleted; subscribers just end. */
  cancel(): void {
    this.cancelled = true
    this.bump()
  }

  /**
   * Wait for the next change or the subscriber's cancellation.
   * @param since - the version the caller already rendered.
   * @param signal - subscriber lifetime.
   */
  async wait(since: number, signal: AbortSignal): Promise<void> {
    await this.changes.wait(since, signal)
  }

  private bump(): void {
    this.changes.bump()
  }
}

/** Live pieces of one Coach Session creation. */
interface CoachHandleRef {
  handle?: CoachAgentHandle
}

/** Release one registration exactly once, whichever owner disposes first. */
function releaseOnce(dispose: () => void): () => void {
  let released = false
  return () => {
    if (released) return
    released = true
    dispose()
  }
}

/**
 * Install the Coach Agent's fixed scope: its complete system prompt, no runtime
 * context, and only the plugin's own tool surface.
 *
 * Both the Turn 1 Session and a Session resumed for follow-ups compose through
 * this one function, so the coach never changes voice mid-conversation.
 * @param agentCtx - the unpublished agent scope.
 * @param systemPrompt - the complete Coach system prompt.
 */
export function installCoachScope(agentCtx: CoachSetupContext, systemPrompt: string): void {
  const disposeSection = agentCtx.systemPrompt.section({
    name: COACH_PROMPT_SECTION,
    order: 0,
    text: systemPrompt,
    complete: true,
  })
  const restoreRuntimeContext = agentCtx.systemPrompt.suppressRuntimeContext()
  const allowed = COACH_TOOLS.filter(name => agentCtx.tools.get(name) !== undefined)
  const disposeTools = agentCtx.tools.restrict({ allow: allowed })
  // The agent scope owns these: the handle itself is owned by the plugin
  // fibre, so a plugin unload disposes the agent and unwinds them with it.
  agentCtx.effect?.(
    () => releaseOnce(() => {
      disposeTools()
      restoreRuntimeContext()
      disposeSection()
    }),
    'gd-practitioner: coach agent setup',
  )
}

/** One user-role prompt message with a fresh identity. */
export function userMessage(text: string): CoachUserMessage {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }
}

/** The part of a submission a prompt may see. */
function reviewSubject(submission: DrillSubmissionInput): ReviewSubject {
  return {
    editedTranscript: submission.editedTranscript,
    ...submission.rawTranscript === undefined ? {} : { rawTranscript: submission.rawTranscript },
    interruptedEarly: submission.interruptedEarly,
    latestTurnRevealedText: submission.latestTurnRevealedText,
  }
}

/** Why one Assistant turn ended, as far as the Host cares. */
export interface TurnEndReason {
  readonly kind: string
  readonly message?: string
}

/** Read the end reason of one `turn/end` event without trusting its shape. */
export function turnEndReason(event: CoachSessionEvent): TurnEndReason {
  const data = event.data as { reason?: { kind?: unknown; error?: { message?: unknown } } } | undefined
  const kind = typeof data?.reason?.kind === 'string' ? data.reason.kind : 'unknown'
  const message = typeof data?.reason?.error?.message === 'string' ? data.reason.error.message : undefined
  return message === undefined ? { kind } : { kind, message }
}

/** What one Coach turn's subscriber reacts to. */
export interface CoachTurnHandlers {
  /** One streamed text delta of the turn. */
  onDelta(text: string): void
  onTurnEnd(reason: TurnEndReason): void
}

/**
 * Subscribe one Coach Session's streamed text and its turn boundary.
 *
 * Turn 1 and every follow-up listen through this one function, so a resubscribe
 * cannot drift from the delta filter or the session identity check.
 * @param agent - the live Coach Agent.
 * @param sessionId - the Coach Session the events must belong to.
 * @param handlers - the callbacks that receive deltas and the turn's end reason.
 * @returns the disposer releasing both listeners.
 */
export function watchCoachTurn(
  agent: CoachAgent,
  sessionId: string,
  handlers: CoachTurnHandlers,
): () => void {
  const offStream = agent.ctx.on('agent/assistant-stream', (payload) => {
    if (payload.agent.id !== sessionId) return
    const { frame } = payload
    if (frame.type !== 'chunk' || frame.chunk.type !== 'text-delta') return
    handlers.onDelta(frame.chunk.text ?? '')
  })
  const offTurn = agent.ctx.on('session/event', (session, event) => {
    if (session.id !== sessionId || event.type !== 'turn/end') return
    handlers.onTurnEnd(turnEndReason(event))
  })
  return () => {
    offStream()
    offTurn()
  }
}

/**
 * The route fields a Coach Session accepts, with absent values left absent.
 * @param route - a configured, inherited, or default route.
 * @returns the per-Session options, or `undefined` when the route is incomplete.
 */
function routeOptions(route: CoachAgentOptions | undefined): CoachCreateOptions['agentOptions'] {
  if (route?.provider === undefined || route.model === undefined) return undefined
  return {
    provider: route.provider,
    model: route.model,
    ...route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort },
    ...route.maxTokens === undefined ? {} : { maxTokens: route.maxTokens },
  }
}

/**
 * The Coach's model route: the configured one verbatim, otherwise the route of
 * the outer host Session, reasoning effort untouched.
 * @param ctx - Host context carrying `agentDefaultModel` as the last fallback.
 * @param coach - route configuration from the plugin row.
 * @param agents - live registry, whose Session options may supply the route.
 * @param parentSessionId - outer host Session the attempt came from, when known.
 * @returns the per-Session agent options, or `undefined` to accept the default.
 */
export function coachAgentOptions(
  ctx: Context,
  coach: CoachConfig,
  agents: CoachAgents,
  parentSessionId: string | undefined,
): CoachCreateOptions['agentOptions'] {
  if (coach.model !== undefined) return routeOptions(coach.model)
  const inherited = parentSessionId === undefined ? undefined : agents.get(parentSessionId)?.options
  if (inherited !== undefined) {
    const routed = routeOptions(inherited)
    if (routed !== undefined) return routed
  }
  const defaults = ctx.get('agentDefaultModel') as AgentDefaultModel | undefined
  return routeOptions(defaults?.currentSelection())
}

/**
 * Owns Coach Sessions for submitted attempts and streams their reviews.
 */
export class AttemptRunner {
  private readonly ctx: Context
  private readonly store: AttemptStore
  private readonly runs = new Map<string, ReviewRun>()
  /** Live Coach handles, so deleting an attempt can release its Session. */
  private readonly handles = new Map<string, CoachAgentHandle>()

  constructor(private readonly deps: AttemptRunnerDeps) {
    this.ctx = deps.ctx
    this.store = deps.store
  }

  /**
   * Persist one answered turn and start its evaluation.
   * @param deckId - deck the Scenario Card belongs to.
   * @param submission - the finished turn, including the timings it is persisted with.
   * @param parentSessionId - outer host Session the attempt was submitted from, when known.
   * @returns the stored attempt, already in `submitting`.
   */
  async submit(deckId: string, submission: DrillSubmissionInput, parentSessionId?: string): Promise<DrillAttempt> {
    const loaded = this.deps.scenario(deckId, submission.scenarioId)
    if (loaded === undefined) {
      throw new Error(`unknown scenario ${deckId}/${submission.scenarioId}`)
    }
    const stamp = new Date().toISOString()
    const snapshot: DrillAttemptSnapshot = {
      title: loaded.detail.title,
      stage: loaded.stageLabel ?? loaded.detail.stage,
      latestTurnSpeaker: loaded.detail.latestTurn.speaker,
      latestTurnText: loaded.detail.latestTurn.text,
      latestTurnRevealedText: submission.latestTurnRevealedText,
      interruptedEarly: submission.interruptedEarly,
    }
    const attempt: DrillAttempt = {
      id: randomUUID(),
      deckId,
      scenarioId: submission.scenarioId,
      ...parentSessionId === undefined ? {} : { parentSessionId },
      scenarioSnapshot: snapshot,
      status: 'submitting',
      createdAt: stamp,
      lastActiveAt: stamp,
      comprehensionTimeMs: submission.comprehensionTimeMs,
      waitTimeMs: submission.waitTimeMs,
      speakingTimeMs: submission.speakingTimeMs,
      inputMode: submission.inputMode,
      ...submission.rawTranscript === undefined ? {} : { rawTranscript: submission.rawTranscript },
      editedTranscript: submission.editedTranscript,
      sessionId: randomUUID(),
      followUpCount: 0,
    }
    await this.store.put(attempt)
    this.start(attempt, loaded)
    return attempt
  }

  /**
   * Re-evaluate a failed attempt with its saved transcript and timers.
   * @param attemptId - the failed attempt.
   * @returns the stored attempt, back in `submitting`.
   */
  async retry(attemptId: string): Promise<DrillAttempt> {
    const stored = this.store.get(attemptId)
    if (stored === undefined) throw new Error(`unknown attempt ${attemptId}`)
    if (stored.status !== 'failed') throw new Error(`attempt ${attemptId} is not retryable`)
    const loaded = this.deps.scenario(stored.deckId, stored.scenarioId)
    if (loaded === undefined) throw new Error(`scenario ${stored.deckId}/${stored.scenarioId} is no longer loaded`)
    // A failed attempt never holds a live Session, so a retry opens a fresh one
    // instead of replaying half an evaluation into the old transcript.
    const attempt: DrillAttempt = {
      ...stored,
      status: 'submitting',
      lastActiveAt: new Date().toISOString(),
      sessionId: randomUUID(),
    }
    delete attempt.failureReason
    delete attempt.evaluation
    await this.store.put(attempt)
    this.start(attempt, loaded)
    return attempt
  }

  /**
   * Abandon one attempt's evaluation and release its live Coach Session.
   *
   * The stored record is the caller's to delete; Session logs stay untouched,
   * because deleting history must never erase what was said in that Session.
   * @param attemptId - attempt whose evaluation must be abandoned.
   */
  async abandon(attemptId: string): Promise<void> {
    const run = this.runs.get(attemptId)
    const handle = this.handles.get(attemptId)
    this.runs.delete(attemptId)
    this.handles.delete(attemptId)
    run?.cancel()
    if (handle !== undefined) await handle.dispose()
  }

  /**
   * Follow one attempt's review until it settles.
   * @param attemptId - attempt identity.
   * @param signal - subscriber lifetime; dropping it never stops the evaluation.
   * @returns the review so far, then the persisted attempt.
   */
  async *follow(attemptId: string, signal: AbortSignal): AsyncIterable<AttemptStreamEvent> {
    const run = this.runs.get(attemptId)
    if (run === undefined) {
      const stored = this.store.get(attemptId)
      if (stored === undefined) return
      yield { kind: 'review', markdown: stored.evaluation?.rawMarkdown ?? '', status: stored.status }
      yield { kind: 'settled', attempt: stored }
      return
    }
    while (!signal.aborted && !run.cancelled) {
      const version = run.current
      yield { kind: 'review', markdown: run.visible, status: run.settled?.status ?? 'submitting' }
      if (run.settled !== undefined) {
        yield { kind: 'settled', attempt: run.settled }
        return
      }
      await run.wait(version, signal)
    }
  }

  /** Start the evaluation of one stored attempt. */
  private start(attempt: DrillAttempt, loaded: LoadedScenario): void {
    const run = new ReviewRun()
    this.runs.set(attempt.id, run)
    void this.evaluate(attempt, loaded, run)
  }

  /** Compose a Coach Session, send the Turn 1 prompt, and wait for its turn to end. */
  private async evaluate(attempt: DrillAttempt, loaded: LoadedScenario, run: ReviewRun): Promise<void> {
    const prompt = buildTurnOnePrompt({
      deck: loaded.deck,
      detail: loaded.detail,
      stageLabel: loaded.stageLabel,
      subject: reviewSubject(this.submissionOf(attempt)),
      commentLanguage: this.deps.coach.commentLanguage,
    })
    const systemPrompt = buildCoachSystemPrompt(this.deps.coach.commentLanguage)
    const handleRef: CoachHandleRef = {}
    const agentOptions = this.agentOptions(attempt.parentSessionId)
    let handle: CoachAgentHandle
    try {
      handle = await this.agents().create({
        sessionId: attempt.sessionId,
        meta: this.sessionMeta(attempt.parentSessionId),
        ...agentOptions === undefined ? {} : { agentOptions },
        setup: (agentCtx, agent) => {
          this.compose(agentCtx, agent, systemPrompt, attempt, run, handleRef)
        },
      })
    } catch (error) {
      await this.settleFailed(attempt, run, messageOf(error))
      return
    }
    // The attempt may have been deleted while its Session was being created.
    if (run.cancelled) {
      await handle.dispose()
      return
    }
    handleRef.handle = handle
    this.handles.set(attempt.id, handle)
    handle.agent.followup(userMessage(prompt))
  }

  /** The submission an attempt records, for prompt assembly on submit and retry. */
  private submissionOf(attempt: DrillAttempt): DrillSubmissionInput {
    return {
      scenarioId: attempt.scenarioId,
      editedTranscript: attempt.editedTranscript,
      comprehensionTimeMs: attempt.comprehensionTimeMs ?? 0,
      waitTimeMs: attempt.waitTimeMs,
      speakingTimeMs: attempt.speakingTimeMs,
      interruptedEarly: attempt.scenarioSnapshot.interruptedEarly,
      latestTurnRevealedText: attempt.scenarioSnapshot.latestTurnRevealedText,
      inputMode: attempt.inputMode,
      ...attempt.rawTranscript === undefined ? {} : { rawTranscript: attempt.rawTranscript },
    }
  }

  /** Idempotently assemble the Coach Agent inside its unpublished scope. */
  private compose(
    agentCtx: CoachSetupContext,
    agent: CoachAgent,
    systemPrompt: string,
    attempt: DrillAttempt,
    run: ReviewRun,
    handleRef: CoachHandleRef,
  ): void {
    installCoachScope(agentCtx, systemPrompt)

    const stopTurn = watchCoachTurn(agent, attempt.sessionId, {
      onDelta: text => run.push(text),
      onTurnEnd: reason => {
        const handle = handleRef.handle
        if (handle === undefined) return
        void this.settle(attempt, run, reason, handle).catch((error: unknown) => {
          this.ctx.logger.error(error)
        })
      },
    })
    // The agent scope owns the subscription: disposing the Coach Agent also
    // releases both listeners, whichever path tears the Session down.
    agentCtx.effect?.(() => stopTurn, 'gd-practitioner: coach turn events')
  }

  /** Persist the settled review and release the Coach Agent handle. */
  private async settle(
    attempt: DrillAttempt,
    run: ReviewRun,
    reason: { kind: string; message?: string },
    handle: CoachAgentHandle,
  ): Promise<void> {
    const { markdown, json } = splitReview(run.rawText)
    const succeeded = reason.kind === 'completed'
    const settled: DrillAttempt = succeeded
      ? {
        ...attempt,
        status: 'completed',
        lastActiveAt: new Date().toISOString(),
        evaluation: parseEvaluation(markdown, json),
      }
      : {
        ...attempt,
        status: 'failed',
        failureReason: reason.message ?? reason.kind,
        lastActiveAt: new Date().toISOString(),
      }
    // A deleted attempt must not be resurrected by the evaluation it outlived.
    if (run.cancelled) {
      this.runs.delete(attempt.id)
      this.handles.delete(attempt.id)
      await handle.dispose()
      return
    }
    try {
      await this.store.put(settled)
    } catch (error) {
      this.ctx.logger.error(error)
      run.finish({ ...attempt, status: 'failed', failureReason: SETTLE_FAILED })
      this.runs.delete(attempt.id)
      this.handles.delete(attempt.id)
      await handle.dispose()
      return
    }
    if (run.cancelled) {
      await this.store.delete(attempt.id)
      this.handles.delete(attempt.id)
      await handle.dispose()
      return
    }
    run.finish(settled)
    this.runs.delete(attempt.id)
    this.handles.delete(attempt.id)
    await handle.dispose()
  }

  /** Settle an attempt whose Coach Agent never started. */
  private async settleFailed(attempt: DrillAttempt, run: ReviewRun, failureReason: string): Promise<void> {
    this.runs.delete(attempt.id)
    if (run.cancelled) return
    const settled: DrillAttempt = {
      ...attempt,
      status: 'failed',
      failureReason,
      lastActiveAt: new Date().toISOString(),
    }
    try {
      await this.store.put(settled)
    } catch (error) {
      this.ctx.logger.error(error)
    }
    run.finish(settled)
  }

  /** The Coach Session's durable lineage and directory facts. */
  private sessionMeta(parentSessionId: string | undefined): CoachCreateOptions['meta'] {
    const directory = this.ctx.get('workingDirectory') as WorkingDirectoryFacts | undefined
    return {
      ...directory === undefined ? {} : { cwd: directory.defaultDirectory },
      ...parentSessionId === undefined ? {} : { parentSession: parentSessionId },
      origin: 'subagent',
    }
  }

  /**
   * The Coach's model route: the configured one verbatim, otherwise the route
   * of the Session the attempt came from, reasoning effort untouched.
   */
  private agentOptions(parentSessionId: string | undefined): CoachCreateOptions['agentOptions'] {
    return coachAgentOptions(this.ctx, this.deps.coach, this.agents(), parentSessionId)
  }

  /** The agent registry; the plugin row refuses to load without it. */
  private agents(): CoachAgents {
    return this.ctx.get('agents') as CoachAgents
  }
}
