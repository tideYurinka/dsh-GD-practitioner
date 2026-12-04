/**
 * Host read seam for the Scenario Drill view. All deck browsing logic lives
 * here once, behind `@Remote`, so the same operations can later back both the
 * browser view and the shared `gd_practice` Agent tool.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-fs'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { Config } from '../config'
import { loadDecks, type DeckCatalog, type DeckSource, type LoadedDeck } from '../deck/loader'
import { toDeckList, toDeckOverview, toScenarioDetail } from '../deck/project'
import type { DeckList, DeckOverview, ScenarioDetail } from '../deck/view'

declare module '@deepseek-ai/cordis' {
  interface Context {
    gdPractice: GdPracticeService
  }
}

export class GdPracticeService extends TypertRemoteService {
  private catalog: Promise<DeckCatalog> | undefined

  constructor(
    ctx: Context,
    private readonly config: Config,
    private readonly source: DeckSource,
  ) {
    super(ctx, 'gdPractice', { namespace: 'gdPractice' })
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
    const scenario = deck.scenarios.find(loaded => loaded.card.id === scenarioId)
    if (scenario === undefined) {
      throw new RemoteError(
        'gd-practice/scenario-not-found',
        `scenario "${scenarioId}" is not in deck "${deckId}"`,
        { deckId, scenarioId },
      )
    }
    return toScenarioDetail(deck, scenario.card)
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
}
