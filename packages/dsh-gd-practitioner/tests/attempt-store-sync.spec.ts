/**
 * Host integration seam for the scenario tree's attempt data: the bounded
 * summary listing, user-only deletion, and the change stream concurrent views
 * follow. Records are seeded into a real storage-domain stand-in; only the
 * outer filesystem is a fixture.
 */
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'

import { AttemptStore } from '../src/host/attempt-store.js'
import { GdPracticeService } from '../src/host/service.js'
import type { DrillAttempt, DrillStoreEvent } from '../src/shared/contract.js'
import { memoryFacility, type MemoryFacility } from './support/attempt-storage.js'
import { createFixtureWorkspace, type FixtureWorkspace } from './support/fixture-decks.js'
import { testFileSystem } from './support/workspace-fs.js'

const DECK = 'sample-deck'
const SCENARIO = 'sc-01-opening-summary'

/** One stored attempt with the distinctive fields the summary must drop or keep. */
function storedAttempt(overrides: Partial<DrillAttempt> = {}): DrillAttempt {
  return {
    id: 'attempt-1',
    deckId: DECK,
    scenarioId: SCENARIO,
    parentSessionId: 'outer-session',
    scenarioSnapshot: {
      title: 'Opening summary on bus fleet turnaround bottlenecks',
      stage: 'Stage 1: Critical Text Evaluation',
      latestTurnSpeaker: 'Chen',
      latestTurnText: 'Let us start with turnaround time.',
      latestTurnRevealedText: '',
      interruptedEarly: false,
    },
    status: 'completed',
    createdAt: '2026-01-01T00:00:00.000Z',
    lastActiveAt: '2026-01-01T00:01:00.000Z',
    waitTimeMs: 1_800,
    speakingTimeMs: 42_000,
    inputMode: 'text',
    editedTranscript: 'A hybrid rollout by substation headroom.',
    sessionId: 'coach-session',
    followUpCount: 0,
    ...overrides,
  }
}

interface Mounted {
  service: GdPracticeService
  store: AttemptStore
  facility: MemoryFacility
  workspace: FixtureWorkspace
  ctx: Context
}

const mounted: Mounted[] = []

/** Mount the service over the fixture deck and an in-memory attempt table. */
async function mount(seed: DrillAttempt[] = []): Promise<Mounted> {
  const workspace = await createFixtureWorkspace()
  const ctx = new Context()
  const facility = memoryFacility(seed)
  ctx.provide('fs', testFileSystem(workspace.base))
  const store = await AttemptStore.open(facility)
  await ctx.plugin(GdPracticeService, {
    decksRoot: 'local-prep',
    defaultWpm: 150,
    store,
    coach: { commentLanguage: 'en' },
  })
  const instance: Mounted = {
    service: ctx.get('gdPractice') as GdPracticeService,
    store,
    facility,
    workspace,
    ctx,
  }
  mounted.push(instance)
  return instance
}

afterEach(async () => {
  for (const instance of mounted.splice(0)) {
    await instance.ctx.fiber.dispose()
    await instance.workspace.dispose()
  }
})

/** Let queued promises and stream iterations run. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 6; turn += 1) await new Promise(resolve => setTimeout(resolve, 0))
}

/** Open one store stream and collect its items. */
function openStream(service: GdPracticeService, deckId = DECK): {
  events: DrillStoreEvent[]
  close: () => void
  done: Promise<void>
} {
  const controller = new AbortController()
  const events: DrillStoreEvent[] = []
  const done = (async () => {
    for await (const event of service.followStore(deckId, controller.signal)) events.push(event)
  })()
  return { events, close: () => { controller.abort() }, done }
}

describe('Drill Attempt tree data', () => {
  it('lists one deck newest first as bounded summaries that carry the rubric total', async () => {
    const { service } = await mount([
      storedAttempt({ id: 'older', createdAt: '2026-01-01T00:00:00.000Z' }),
      storedAttempt({
        id: 'newer',
        createdAt: '2026-01-02T00:00:00.000Z',
        evaluation: {
          overallSummary: 'Solid.',
          dimensions: [
            { key: 'content', label: 'Content', score: 4, comment: '' },
            { key: 'interaction', label: 'Interaction', score: 3, comment: '' },
            { key: 'language', label: 'Language', comment: 'unscored' },
          ],
          rawMarkdown: '## Overall\nSolid.',
        },
      }),
      // An attempt whose scenario file was removed from disk still belongs to the deck.
      storedAttempt({ id: 'orphan', scenarioId: 'sc-removed', createdAt: '2026-01-03T00:00:00.000Z' }),
      storedAttempt({ id: 'other-deck', deckId: 'another-deck' }),
    ])

    const rows = await service.listAttempts(DECK)

    expect(rows.map(row => row.id)).toEqual(['orphan', 'newer', 'older'])
    expect(rows[1]).toMatchObject({
      scenarioId: SCENARIO,
      status: 'completed',
      waitTimeMs: 1_800,
      speakingTimeMs: 42_000,
      title: 'Opening summary on bus fleet turnaround bottlenecks',
      totalScore: 7,
    })
    expect(rows[2]?.totalScore).toBeUndefined()
    expect('editedTranscript' in rows[1]!).toBe(false)

    expect((await service.listAttempts(DECK, 2)).map(row => row.id)).toEqual(['orphan', 'newer'])
  })

  it('deletes one stored attempt and reports whether it existed', async () => {
    const { service, facility } = await mount([storedAttempt()])

    expect(await service.deleteDrillAttempt('attempt-1')).toBe(true)
    expect(facility.records.size).toBe(0)
    expect(await service.deleteDrillAttempt('attempt-1')).toBe(false)
  })

  it('streams a fresh snapshot on attempt writes, deletions, and deck reloads', async () => {
    const { service, store } = await mount()
    const stream = openStream(service)
    await settle()

    expect(stream.events).toEqual([{ kind: 'attempts', deckId: DECK, attempts: [] }])

    await store.put(storedAttempt())
    await settle()
    const written = stream.events.at(-1)
    expect(written).toMatchObject({ kind: 'attempts' })
    expect(written?.kind === 'attempts' ? written.attempts.map(row => row.id) : []).toEqual(['attempt-1'])

    await store.delete('attempt-1')
    await settle()
    const removed = stream.events.at(-1)
    expect(removed?.kind === 'attempts' ? removed.attempts : []).toEqual([])

    // A note-only write is another store write, so note edits reach every view too.
    await store.put(storedAttempt({ userNote: 'Watch the phrasing.' }))
    await settle()
    const noted = stream.events.at(-1)
    expect(noted?.kind === 'attempts' ? noted.attempts.map(row => row.id) : []).toEqual(['attempt-1'])

    await service.reloadDecks()
    await settle()
    expect(stream.events.at(-1)).toEqual({ kind: 'reload', deckId: DECK })

    stream.close()
    await stream.done
  })
})
