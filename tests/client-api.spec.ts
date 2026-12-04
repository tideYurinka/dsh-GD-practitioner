/** The production Client Remote adapter: mount ordering and result unwrapping. */
import type { Context } from '@deepseek-ai/cordis'
import { RemoteError, type RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { describe, expect, it, vi } from 'vitest'
import { createRemoteApi } from '../src/client/api'
import type { DeckList, DeckOverview, ScenarioDetail } from '../src/deck/view'

const EMPTY_LIST: DeckList = { decks: [], warnings: [] }

function contextOf(namespace: Record<string, unknown>): Context {
  return { remote: { gdPractice: namespace } } as unknown as Context
}

describe('Client Remote adapter', () => {
  it('awaits the mount before the first call and unwraps successful results', async () => {
    const ensureMounted = vi.fn(async () => async () => {})
    const ctx = contextOf({
      listDecks: async (): Promise<RemoteResult<DeckList>> => ({ ok: true, value: EMPTY_LIST }),
      reloadDecks: async (): Promise<RemoteResult<DeckList>> => ({ ok: true, value: EMPTY_LIST }),
      getDeckOverview: async (): Promise<RemoteResult<DeckOverview>> =>
        (({ ok: true, value: { deck: { id: 'deck-1', title: 'Deck', cardLanguage: 'en', scenarioCount: 0, maxTotalScore: 15 }, stages: [], scenarios: [], warnings: [] } })),
      getScenarioDetail: async (): Promise<RemoteResult<ScenarioDetail>> => ({
        ok: true,
        value: {
          scenario: { id: 'sc-1', order: 1, title: 'Scenario', stage: 'stage1', likelihood: 3, speakingCardCount: 0 },
          stageLabel: 'Stage 1',
          background: 'Background.',
          priorTurns: [],
          latestTurn: { speaker: 'Peer A', text: 'Turn.' },
          speakingCards: [],
        },
      }),
    })
    const api = createRemoteApi(ctx, ensureMounted)

    await expect(api.listDecks()).resolves.toEqual(EMPTY_LIST)
    await expect(api.reloadDecks()).resolves.toEqual(EMPTY_LIST)
    await expect(api.getDeckOverview('deck-1')).resolves.toMatchObject({ deck: { id: 'deck-1' } })
    await expect(api.getScenarioDetail('deck-1', 'sc-1')).resolves.toMatchObject({
      scenario: { id: 'sc-1' },
    })
    expect(ensureMounted).toHaveBeenCalledTimes(4)
  })

  it('unwraps attempt pages and disposes the store stream after it stops', async () => {
    const dispose = vi.fn()
    const ctx = contextOf({
      listAttempts: async (): Promise<RemoteResult<{ attempts: never[] }>> => ({ ok: true, value: { attempts: [] } }),
      followStore: () => ({
        async *[Symbol.asyncIterator]() {
          yield { type: 'decks-reloaded' }
        },
        dispose,
      }),
    })
    const api = createRemoteApi(ctx, async () => async () => {})

    await expect(api.listAttempts({ deckId: 'deck-1' })).resolves.toEqual({ attempts: [] })

    const events: unknown[] = []
    for await (const event of api.followStore('deck-1')) events.push(event)
    expect(events).toEqual([{ type: 'decks-reloaded' }])
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it('rejects with the Host Remote failure unchanged', async () => {
    const failure = new RemoteError(
      'gd-practice/deck-not-found',
      'deck "missing" is not loaded',
      { deckId: 'missing' },
    )
    const ctx = contextOf({
      getDeckOverview: async (): Promise<RemoteResult<DeckOverview>> => ({ ok: false, error: failure }),
    })
    const api = createRemoteApi(ctx, async () => async () => {})

    await expect(api.getDeckOverview('missing')).rejects.toMatchObject({
      code: 'gd-practice/deck-not-found',
      details: { deckId: 'missing' },
    })
  })
})
