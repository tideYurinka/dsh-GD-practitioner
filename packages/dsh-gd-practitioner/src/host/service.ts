/**
 * Host service owning every Scenario Deck read. The browser view is one caller
 * of these operations; the read-only `gd_practice` Agent tool is the other and
 * will call the same methods rather than re-implementing them.
 */
import { TypertRemoteService, Remote } from '@deepseek-ai/dsh-typert-protocol'
import type { Context } from '@deepseek-ai/cordis'

import type { DeckCatalog, ScenarioDetail, VoicePreference } from '../shared/contract.js'
import { bindDeckFs, type DshFileSystem } from './deck-fs.js'
import { loadDecks, type DeckLoadResult } from './deck-loader.js'

/** What the service needs from its plugin row. */
export interface GdPracticeServiceConfig {
  /** Decks root, relative to the Host working directory or absolute. */
  decksRoot: string
  /** `Config.speechProviderId`, relayed to the Client's Push-to-Talk preflight. */
  speechProviderId?: string
}

/** Cordis service key and Remote namespace of the Scenario Drill service. */
export const GD_PRACTICE_SERVICE = 'gdPractice'

/**
 * Read-only access to the workspace's local Scenario Decks.
 *
 * Decks are read from disk once and retained; `reloadDecks` forces a fresh scan
 * so edited YAML is picked up without restarting the Host. Local decks stay
 * read-only: nothing here writes to disk.
 */
export class GdPracticeService extends TypertRemoteService {
  private loaded: DeckLoadResult | undefined

  constructor(ctx: Context, private readonly config: GdPracticeServiceConfig) {
    super(ctx, GD_PRACTICE_SERVICE)
  }

  /** Decks, stages, and scenario rows for the browsing view. */
  @Remote
  async listDecks(): Promise<DeckCatalog> {
    return (await this.load(false)).catalog
  }

  /** Re-read every deck from disk and return the refreshed catalog. */
  @Remote
  async reloadDecks(): Promise<DeckCatalog> {
    return (await this.load(true)).catalog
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

  private async load(reload: boolean): Promise<DeckLoadResult> {
    if (!reload && this.loaded !== undefined) return this.loaded
    const { deckFs, root } = await bindDeckFs(this.ctx.get('fs') as DshFileSystem, this.config.decksRoot)
    this.loaded = await loadDecks(root, deckFs)
    return this.loaded
  }
}
