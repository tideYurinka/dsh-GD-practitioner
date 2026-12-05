/**
 * Host service owning every Scenario Drill operation. The browser view is one
 * caller; the `gd_practice` Agent tool is the other and calls the same methods
 * rather than re-implementing them.
 *
 * Decks are read-only local YAML; Drill Attempts are durable records in
 * `ctx.storageDomain`, evaluated by one dedicated Coach Session per attempt.
 */
import { TypertRemoteService, Remote } from '@deepseek-ai/dsh-typert-protocol'
import type { Context } from '@deepseek-ai/cordis'

import type {
  AttemptDetail,
  AttemptStreamEvent,
  DeckCatalog,
  DeckOverview,
  DrillAttempt,
  DrillAttemptSummary,
  DrillStoreEvent,
  DrillSubmissionInput,
  FollowUpStreamEvent,
  PracticePreferences,
  ScenarioDetail,
  SourceExcerpt,
} from '../shared/contract.js'
import { ATTEMPT_WINDOW_LIMIT } from '../shared/contract.js'
import { AttemptRunner, type LoadedScenario } from './attempt-runner.js'
import type { AttemptStore } from './attempt-store.js'
import { AttemptSync } from './attempt-sync.js'
import type { CoachConfig } from './coach-config.js'
import { bindDeckFs, type DshFileSystem } from './deck-fs.js'
import { loadDecks, type DeckLoadResult } from './deck-loader.js'
import { FollowUpManager } from './follow-up.js'
import { buildDeckOverview, buildSourceExcerpt } from './overview.js'
import type { SessionQueryLike } from './session-read.js'

/** What the service needs from its plugin row. */
export interface GdPracticeServiceConfig {
  /** Decks root, relative to the Host working directory or absolute. */
  decksRoot: string
  /** `Config.speechProviderId`, relayed to the Client's Push-to-Talk preflight. */
  speechProviderId?: string
  /** `Config.defaultWpm`, the reveal pace a browser without its own value starts at. */
  defaultWpm: number
  /** Durable attempt records, opened by the plugin row. */
  store: AttemptStore
  /** Coach Agent route and commentary language. */
  coach: CoachConfig
}

/** Cordis service key and Remote namespace of the Scenario Drill service. */
export const GD_PRACTICE_SERVICE = 'gdPractice'

/** The `ctx.sessions` facet that carries a calling Session's workspace root. */
interface SessionStoreLike {
  get(id: string): { readonly header?: { readonly cwd?: string } } | undefined
}

/**
 * Read-only access to local Scenario Decks plus durable Drill Attempts.
 *
 * Decks are read from disk once and retained; `reloadDecks` forces a fresh scan
 * so edited YAML is picked up without restarting the Host. Nothing here writes
 * to the decks.
 */
export class GdPracticeService extends TypertRemoteService {
  private loaded: DeckLoadResult | undefined
  /** Root `loaded` was scanned from, so a caller in another workspace rescans. */
  private loadedRoot: string | undefined
  private readonly attempts: AttemptRunner
  private readonly sync: AttemptSync
  private readonly followUps: FollowUpManager

  constructor(ctx: Context, private readonly config: GdPracticeServiceConfig) {
    super(ctx, GD_PRACTICE_SERVICE)
    this.attempts = new AttemptRunner({
      ctx,
      store: config.store,
      coach: config.coach,
      scenario: (deckId, scenarioId) => this.findScenario(deckId, scenarioId),
    })
    this.sync = new AttemptSync(config.store)
    ctx.effect(() => () => { this.sync.dispose() }, 'gd-practitioner: attempt change stream')
    this.followUps = new FollowUpManager({ ctx, store: config.store, coach: config.coach })
    ctx.effect(() => async () => { await this.followUps.close() }, 'gd-practitioner: follow-up handles')
    // Cold playback needs the session reader; the drill itself does not, so the
    // reader is mounted optionally instead of gating the whole plugin row.
    ctx.inject(['sessionQuery'], (child) => {
      this.followUps.attachQuery(child.get('sessionQuery') as SessionQueryLike)
      return () => { this.followUps.attachQuery(undefined) }
    })
  }

  /**
   * Decks, stages, and scenario rows for the browsing view.
   * @param sessionId - calling Session whose workspace root anchors a relative `decksRoot`.
   */
  @Remote
  async listDecks(sessionId?: string): Promise<DeckCatalog> {
    return (await this.load(false, sessionId)).catalog
  }

  /**
   * Re-read every deck from disk and return the refreshed catalog.
   * @param sessionId - calling Session whose workspace root anchors a relative `decksRoot`.
   */
  @Remote
  async reloadDecks(sessionId?: string): Promise<DeckCatalog> {
    const loaded = await this.load(true, sessionId)
    // Every open view follows this deck's stream, so a manual reload reaches them too.
    this.sync.reloaded()
    return loaded.catalog
  }

  /**
   * One Scenario Card with its Speaking Cards, or `null` when it is gone.
   * @param deckId - deck holding the card.
   * @param scenarioId - card id within the deck.
   * @param sessionId - calling Session whose workspace root anchors a relative `decksRoot`.
   */
  @Remote
  async getScenarioDetail(deckId: string, scenarioId: string, sessionId?: string): Promise<ScenarioDetail | null> {
    const loaded = await this.load(false, sessionId)
    return loaded.decks.get(deckId)?.scenarios.get(scenarioId) ?? null
  }

  /**
   * One deck's cards and practice metrics, derived from its stored attempts.
   *
   * The records come from the same bounded window the browser tree follows, so
   * the metrics a caller reads here are the ones the tree shows.
   * @param deckId - deck to summarize.
   * @param sessionId - calling Session whose workspace root anchors a relative `decksRoot`.
   * @returns the overview, or `null` when no such deck is loaded.
   */
  @Remote
  async getDeckOverview(deckId: string, sessionId?: string): Promise<DeckOverview | null> {
    const loaded = await this.load(false, sessionId)
    const deck = loaded.decks.get(deckId)
    if (deck === undefined) return null
    return buildDeckOverview(
      deck.summary,
      this.sync.list(deckId, ATTEMPT_WINDOW_LIMIT),
      loaded.catalog.warnings.filter(warning => warning.deckId === deckId),
    )
  }

  /**
   * One source-catalog entry as bounded descriptive text.
   * @param deckId - deck holding the source catalog.
   * @param sourceId - catalog entry id, as a Speaking Card references it.
   * @param sessionId - calling Session whose workspace root anchors a relative `decksRoot`.
   * @returns the excerpt, or `null` when the deck or entry is not loaded.
   */
  @Remote
  async getSourceExcerpt(deckId: string, sourceId: string, sessionId?: string): Promise<SourceExcerpt | null> {
    const loaded = await this.load(false, sessionId)
    const entry = loaded.decks.get(deckId)?.deck.sourceCatalog.find(source => source.id === sourceId)
    if (entry === undefined) return null
    return buildSourceExcerpt(deckId, entry)
  }

  /**
   * The attempt one Coach Session was created for.
   * @param sessionId - the calling Agent's Session id.
   * @returns that attempt's id, or `undefined` for every other caller.
   */
  coachAttemptId(sessionId: string): string | undefined {
    return this.config.store.list().find(attempt => attempt.sessionId === sessionId)?.id
  }

  /**
   * How many attempts one deck has stored, including those beyond the listing window.
   * @param deckId - deck to count.
   */
  countAttempts(deckId: string): number {
    return this.sync.count(deckId)
  }

  /**
   * Practice preferences of this plugin row. The Client preflights speech before
   * it can time a response, and it seeds its reveal pace from the row's default,
   * so both have to be readable without a Session or a rendered card.
   */
  @Remote
  async getPreferences(): Promise<PracticePreferences> {
    return {
      speechProviderId: this.config.speechProviderId ?? null,
      defaultWpm: this.config.defaultWpm,
    }
  }

  /**
   * Persist one answered turn and begin its evaluation.
   * @param deckId - deck the Scenario Card belongs to.
   * @param submission - the finished turn; timings are stored, never prompted.
   * @param parentSessionId - outer host Session the attempt came from, for provenance when known.
   * @returns the stored attempt, already in `submitting`.
   */
  @Remote
  async submitDrillAttempt(
    deckId: string,
    submission: DrillSubmissionInput,
    parentSessionId?: string,
  ): Promise<DrillAttempt> {
    await this.load(false, parentSessionId)
    return await this.attempts.submit(deckId, submission, parentSessionId)
  }

  /**
   * Re-evaluate one failed attempt with its saved transcript and timers.
   * @param attemptId - the failed attempt.
   * @param sessionId - calling Session whose workspace root anchors a relative `decksRoot`.
   * @returns the stored attempt, back in `submitting`.
   */
  @Remote
  async retryDrillAttempt(attemptId: string, sessionId?: string): Promise<DrillAttempt> {
    await this.load(false, sessionId)
    return await this.attempts.retry(attemptId)
  }

  /**
   * Stream one attempt's review while the Coach Agent writes it.
   * @param attemptId - attempt identity.
   * @param signal - subscriber lifetime; cancelling it never stops the evaluation.
   * @returns the review so far, then the persisted attempt.
   */
  @Remote({ mode: 'stream' })
  async *followAttemptStream(attemptId: string, signal: AbortSignal): AsyncIterable<AttemptStreamEvent> {
    yield* this.attempts.follow(attemptId, signal)
  }

  /**
   * The scenario tree's attempt history for one deck, newest first.
   * @param deckId - deck the tree shows.
   * @param limit - rows to return; the Host caps it so a huge history stays cheap.
   * @returns bounded summaries, without transcripts or review bodies.
   */
  @Remote
  async listAttempts(deckId: string, limit?: number): Promise<DrillAttemptSummary[]> {
    return this.sync.list(deckId, limit)
  }

  /**
   * Delete one stored attempt. User-only: never reachable from an Agent tool.
   * @param attemptId - attempt to remove.
   * @returns whether a record was removed.
   */
  @Remote
  async deleteDrillAttempt(attemptId: string): Promise<boolean> {
    // Release the Coach Session before the record disappears, so a review still
    // streaming cannot write the deleted attempt back.
    await this.attempts.abandon(attemptId)
    return await this.config.store.delete(attemptId)
  }

  /**
   * Follow one deck's tree state: attempts and deck reloads.
   * @param deckId - deck the tree shows.
   * @param signal - subscriber lifetime.
   * @returns the current snapshot, then one per change.
   */
  @Remote({ mode: 'stream' })
  async *followStore(deckId: string, signal: AbortSignal): AsyncIterable<DrillStoreEvent> {
    yield* this.sync.follow(deckId, signal)
  }

  /**
   * One stored attempt with its evaluation snapshot and prior follow-up
   * conversation, read cold. No Agent is woken, and any outer host Session may
   * read it because `parentSessionId` is provenance only.
   * @param attemptId - attempt identity.
   * @returns the attempt and its follow-ups, or `null` when it is not stored.
   */
  @Remote
  async getAttemptDetail(attemptId: string): Promise<AttemptDetail | null> {
    return await this.followUps.detail(attemptId)
  }

  /**
   * Ask one completed attempt a follow-up and stream the coach's short answer.
   * @param attemptId - attempt identity.
   * @param question - what the learner asked.
   * @param signal - subscriber lifetime; dropping it leaves the turn running.
   * @returns the reply's deltas, then the attempt with its bumped follow-up count.
   */
  @Remote({ mode: 'stream' })
  async *sendFollowUp(attemptId: string, question: string, signal: AbortSignal): AsyncIterable<FollowUpStreamEvent> {
    yield* this.followUps.send(attemptId, question, signal)
  }

  /**
   * Dispose the idle Coach handle of one attempt when its card is left.
   * @param attemptId - attempt identity.
   */
  @Remote
  async releaseAttemptHandle(attemptId: string): Promise<void> {
    await this.followUps.release(attemptId)
  }

  /**
   * Store one personal review note on an attempt; deck YAML is never touched.
   * @param attemptId - attempt identity.
   * @param note - note text, at most 4000 characters; blank clears it.
   * @returns the stored attempt.
   */
  @Remote
  async updateAttemptNote(attemptId: string, note: string): Promise<DrillAttempt> {
    return await this.followUps.updateNote(attemptId, note)
  }

  /** One Scenario Card with the deck it was read from. */
  private findScenario(deckId: string, scenarioId: string): LoadedScenario | undefined {
    const deck = this.loaded?.decks.get(deckId)
    if (deck === undefined) return undefined
    const detail = deck.scenarios.get(scenarioId)
    if (detail === undefined) return undefined
    return {
      deck: deck.deck,
      detail,
      stageLabel: deck.summary.stages.find(stage => stage.id === detail.stage)?.label,
    }
  }

  /** Workspace root of one calling Session, or `undefined` when this Host has no such live Session. */
  private sessionCwd(sessionId: string | undefined): string | undefined {
    if (sessionId === undefined) return undefined
    const sessions = this.ctx.get('sessions') as SessionStoreLike | undefined
    return sessions?.get(sessionId)?.header?.cwd
  }

  private async load(reload: boolean, sessionId?: string): Promise<DeckLoadResult> {
    const fs = this.ctx.get('fs') as DshFileSystem
    const cwd = this.sessionCwd(sessionId)
    const { deckFs, root } = await bindDeckFs(fs, this.config.decksRoot, cwd)
    // The same root keeps its scan; a caller from another workspace gets its own.
    if (!reload && this.loaded !== undefined && this.loadedRoot === root) return this.loaded
    this.loaded = await loadDecks(root, deckFs)
    this.loadedRoot = root
    return this.loaded
  }
}
