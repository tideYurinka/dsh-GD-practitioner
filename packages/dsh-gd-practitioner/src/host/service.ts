/**
 * Host service owning every Scenario Drill operation. The browser view is one
 * caller; an Agent tool will be the other and calls the same methods rather than
 * re-implementing them.
 *
 * Decks are read-only local YAML; Drill Attempts are durable records in
 * `ctx.storageDomain`, evaluated by one dedicated Coach Session per attempt.
 */
import { TypertRemoteService, Remote } from '@deepseek-ai/dsh-typert-protocol'
import type { Context } from '@deepseek-ai/cordis'

import type {
  AttemptStreamEvent,
  DeckCatalog,
  DrillAttempt,
  DrillAttemptSummary,
  DrillStoreEvent,
  DrillSubmissionInput,
  ScenarioDetail,
  VoicePreference,
} from '../shared/contract.js'
import { AttemptRunner, type LoadedScenario } from './attempt-runner.js'
import type { AttemptStore } from './attempt-store.js'
import { AttemptSync } from './attempt-sync.js'
import type { CoachConfig } from './coach-config.js'
import { bindDeckFs, type DshFileSystem } from './deck-fs.js'
import { loadDecks, type DeckLoadResult } from './deck-loader.js'

/** What the service needs from its plugin row. */
export interface GdPracticeServiceConfig {
  /** Decks root, relative to the Host working directory or absolute. */
  decksRoot: string
  /** `Config.speechProviderId`, relayed to the Client's Push-to-Talk preflight. */
  speechProviderId?: string
  /** Durable attempt records, opened by the plugin row. */
  store: AttemptStore
  /** Coach Agent route and commentary language. */
  coach: CoachConfig
}

/** Cordis service key and Remote namespace of the Scenario Drill service. */
export const GD_PRACTICE_SERVICE = 'gdPractice'

/**
 * Read-only access to local Scenario Decks plus durable Drill Attempts.
 *
 * Decks are read from disk once and retained; `reloadDecks` forces a fresh scan
 * so edited YAML is picked up without restarting the Host. Nothing here writes
 * to the decks.
 */
export class GdPracticeService extends TypertRemoteService {
  private loaded: DeckLoadResult | undefined
  private readonly attempts: AttemptRunner
  private readonly sync: AttemptSync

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
  }

  /** Decks, stages, and scenario rows for the browsing view. */
  @Remote
  async listDecks(): Promise<DeckCatalog> {
    return (await this.load(false)).catalog
  }

  /** Re-read every deck from disk and return the refreshed catalog. */
  @Remote
  async reloadDecks(): Promise<DeckCatalog> {
    const loaded = await this.load(true)
    // Every open view follows this deck's stream, so a manual reload reaches them too.
    this.sync.reloaded()
    return loaded.catalog
  }

  /** One Scenario Card with its Speaking Cards, or `null` when it is gone. */
  @Remote
  async getScenarioDetail(deckId: string, scenarioId: string): Promise<ScenarioDetail | null> {
    const loaded = await this.load(false)
    return loaded.decks.get(deckId)?.scenarios.get(scenarioId) ?? null
  }

  /**
   * Voice preference of this plugin row. The Client preflights speech before it
   * can time a response, so the configured provider has to be readable without
   * a Session or a rendered card.
   */
  @Remote
  async getVoicePreference(): Promise<VoicePreference> {
    return { providerId: this.config.speechProviderId ?? null }
  }

  /**
   * Persist one answered turn and begin its evaluation.
   * @param deckId - deck the Scenario Card belongs to.
   * @param submission - the finished turn; timings are stored, never prompted.
   * @param parentSessionId - outer host Session the attempt came from, for provenance.
   * @returns the stored attempt, already in `submitting`.
   */
  @Remote
  async submitDrillAttempt(
    deckId: string,
    submission: DrillSubmissionInput,
    parentSessionId: string,
  ): Promise<DrillAttempt> {
    await this.load(false)
    return await this.attempts.submit(deckId, submission, parentSessionId)
  }

  /**
   * Re-evaluate one failed attempt with its saved transcript and timers.
   * @param attemptId - the failed attempt.
   * @returns the stored attempt, back in `submitting`.
   */
  @Remote
  async retryDrillAttempt(attemptId: string): Promise<DrillAttempt> {
    await this.load(false)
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

  private async load(reload: boolean): Promise<DeckLoadResult> {
    if (!reload && this.loaded !== undefined) return this.loaded
    const { deckFs, root } = await bindDeckFs(this.ctx.get('fs') as DshFileSystem, this.config.decksRoot)
    this.loaded = await loadDecks(root, deckFs)
    return this.loaded
  }
}
