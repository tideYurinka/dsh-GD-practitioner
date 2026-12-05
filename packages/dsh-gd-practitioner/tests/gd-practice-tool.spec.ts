/**
 * Host integration seam for the shared `gd_practice` Agent tool: the same
 * `GdPracticeService` operations the view calls through `@Remote`, exposed to
 * Agent callers with one action parameter, bounded outputs, and the Coach
 * Session's own-attempt scope.
 *
 * Nothing here reaches into the tool's internals: every expectation is a
 * return value, a stored record, or a failure reason the corresponding
 * `@Remote` call also produces.
 */
import { readFile, writeFile } from 'node:fs/promises'

import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'

import { AttemptStore } from '../src/host/attempt-store.js'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'

import { deriveTree } from '../src/client/tree/model.js'
import { NOTE_TOO_LONG } from '../src/host/follow-up.js'
import { GdPracticeService } from '../src/host/service.js'
import { ACTION_FORBIDDEN, ATTEMPT_FORBIDDEN, registerGdPracticeTool, GD_PRACTICE_ACTIONS } from '../src/host/tool.js'
import { ATTEMPT_WINDOW_LIMIT } from '../src/shared/contract.js'
import type {
  DeckCatalog,
  DeckOverview,
  DrillAttempt,
  DrillAttemptSummary,
  ScenarioDetail,
  SourceExcerpt,
} from '../src/shared/contract.js'
import { memoryFacility, type MemoryFacility } from './support/attempt-storage.js'
import { createFixtureWorkspace, type FixtureWorkspace } from './support/fixture-decks.js'
import { callTool, definitionOf, recordingTools, type ToolRegistryRecorder } from './support/tool-registry.js'
import { testFileSystem } from './support/workspace-fs.js'

const DECK = 'sample-deck'
const SCENARIO = 'sc-01-opening-summary'

const mounted: Mounted[] = []

interface Mounted {
  ctx: Context
  service: GdPracticeService
  store: AttemptStore
  tool: ToolDefinition
  registry: ToolRegistryRecorder
  facility: MemoryFacility
  workspace: FixtureWorkspace
}

/** The `ctx.sessions` facet the tool reads to recognise a subagent-origin Session. */
interface SessionsLike {
  get(id: string): { readonly header?: { readonly origin?: 'subagent' } } | undefined
}

/** Mount the service and the tool over the fixture deck and an in-memory table. */
async function mount(seed: DrillAttempt[] = [], options: { sessions?: SessionsLike } = {}): Promise<Mounted> {
  const workspace = await createFixtureWorkspace()
  const ctx = new Context()
  const facility = memoryFacility(seed)
  const registry = recordingTools()
  ctx.provide('fs', testFileSystem(workspace.base))
  ctx.provide('tools', registry.service as never)
  if (options.sessions !== undefined) ctx.provide('sessions', options.sessions as never)
  const store = await AttemptStore.open(facility)
  await ctx.plugin(GdPracticeService, {
    decksRoot: 'local-prep',
    defaultWpm: 150,
    store,
    coach: { commentLanguage: 'en' },
  })
  const tool = registerGdPracticeTool(ctx)
  const seam: Mounted = {
    ctx,
    service: ctx.get('gdPractice') as GdPracticeService,
    store,
    tool,
    registry,
    facility,
    workspace,
  }
  mounted.push(seam)
  return seam
}

afterEach(async () => {
  for (const seam of mounted.splice(0)) {
    await seam.ctx.fiber.dispose()
    await seam.workspace.dispose()
  }
})

/**
 * One stored attempt with the fields a deck overview, a listing, and a note
 * write read or leave alone.
 */
function storedAttempt(overrides: Partial<DrillAttempt> = {}): DrillAttempt {
  const id = overrides.id ?? 'attempt-1'
  return {
    id,
    deckId: DECK,
    scenarioId: SCENARIO,
    parentSessionId: 'outer-session',
    scenarioSnapshot: {
      title: 'Opening summary on bus fleet turnaround bottlenecks',
      stage: 'Stage 1: Critical Text Evaluation',
      latestTurnSpeaker: 'Host / Prompt',
      latestTurnText: 'Let us open Stage 1.',
      latestTurnRevealedText: '',
      interruptedEarly: false,
    },
    status: 'completed',
    createdAt: '2026-01-01T00:01:00.000Z',
    lastActiveAt: '2026-01-01T00:02:00.000Z',
    waitTimeMs: 1_000,
    speakingTimeMs: 30_000,
    inputMode: 'text',
    editedTranscript: 'A hybrid rollout by substation headroom.',
    sessionId: `coach-${id}`,
    followUpCount: 0,
    ...overrides,
  }
}

/** One evaluated attempt whose rubric dimensions sum to `score`. */
function scoredAttempt(id: string, createdAt: string, waitTimeMs: number, score: number): DrillAttempt {
  return storedAttempt({
    id,
    createdAt,
    waitTimeMs,
    status: 'completed',
    evaluation: {
      overallSummary: 'Clear framing.',
      dimensions: [{ key: 'content', label: 'Content development', score, comment: 'Grounded.' }],
      rawMarkdown: 'Clear framing.',
    },
  })
}

/** The message one rejected call reports, exactly as a caller sees it. */
async function failureOf(call: () => Promise<unknown>): Promise<string> {
  try {
    await call()
  } catch (error: unknown) {
    return error instanceof Error ? error.message : String(error)
  }
  throw new Error('the call was expected to fail')
}

describe('gd_practice read actions', () => {
  it('returns exactly the deck catalog the view reads', async () => {
    const { service, tool, workspace } = await mount()

    const fromTool = await callTool(tool, { action: 'list_decks' }) as DeckCatalog
    const fromRemote = await service.listDecks()

    expect(fromTool).toEqual(fromRemote)
    expect(fromTool.decks.map(deck => deck.id)).toEqual([DECK])
    expect(fromTool.decksRoot).toBe(workspace.root)
  })

  it('reloads decks from disk through the same service and state the view reloads', async () => {
    const { service, tool, workspace } = await mount()
    const deckFile = `${workspace.deckDir}/deck.yaml`
    const original = await readFile(deckFile, 'utf8')
    await writeFile(
      deckFile,
      original.replace('Sample Engineering Discussion Deck (Synthetic Fixture)', 'Edited Engineering Discussion Deck'),
      'utf8',
    )

    const fromTool = await callTool(tool, { action: 'reload_decks' }) as DeckCatalog

    // The reload is a state change both callers observe: the view's cached read is refreshed.
    expect(fromTool.decks[0]?.title).toBe('Edited Engineering Discussion Deck')
    expect((await service.listDecks()).decks[0]?.title).toBe('Edited Engineering Discussion Deck')
    expect(fromTool).toEqual(await service.listDecks())
  })

  it('opens the same deck overview, with the metrics the tree shows', async () => {
    const seed = [
      scoredAttempt('attempt-1', '2026-01-01T01:00:00.000Z', 1_000, 12),
      scoredAttempt('attempt-2', '2026-01-01T02:00:00.000Z', 3_000, 3),
      storedAttempt({
        id: 'attempt-3',
        scenarioId: 'sc-02-challenge-assumption',
        status: 'failed',
        createdAt: '2026-01-01T03:00:00.000Z',
        waitTimeMs: 2_000,
      }),
    ]
    const { service, tool } = await mount(seed)

    const overview = await callTool(tool, { action: 'get_deck_overview', deckId: DECK }) as DeckOverview

    expect(overview.stages.map(stage => stage.id)).toEqual(['stage1', 'stage2'])
    expect(overview.maxTotalScore).toBe(15)
    // Derived, not stored: two attempts on the first card, one failed on the second.
    expect(overview.metrics).toEqual({ practiced: 1, recentAverageScore: 7.5 })
    expect(overview.scenarios).toHaveLength(2)
    expect(overview.scenarios[0]).toMatchObject({
      id: SCENARIO,
      attempts: 2,
      completed: 2,
      latestScore: 3,
    })
    expect(overview.scenarios[1]).toMatchObject({
      id: 'sc-02-challenge-assumption',
      attempts: 1,
      completed: 0,
    })
    expect(overview.archived).toEqual([])
    expect(overview.warnings).toEqual([])

    // The view's own read keeps the wait metrics the projection drops.
    const fromView = await service.getDeckOverview(DECK)
    expect(fromView?.metrics.averageWaitMs).toBe(2_000)
    expect(fromView?.scenarios[0]?.latestWaitMs).toBe(3_000)
    expect(fromView?.scenarios[1]?.latestWaitMs).toBe(2_000)
  })

  it('never returns the wait metrics to an Agent, while the view keeps them', async () => {
    const seed = [
      scoredAttempt('attempt-1', '2026-01-01T01:00:00.000Z', 1_800, 12),
      storedAttempt({
        id: 'attempt-2',
        scenarioId: 'sc-02-challenge-assumption',
        status: 'failed',
        waitTimeMs: 2_400,
        createdAt: '2026-01-01T02:00:00.000Z',
      }),
    ]
    const { service, tool } = await mount(seed)
    const coach = { id: 'coach-attempt-1' }

    const fromCoach = await callTool(tool, { action: 'get_deck_overview', deckId: DECK }, coach) as DeckOverview
    const fromOuter = await callTool(tool, { action: 'get_deck_overview', deckId: DECK }) as DeckOverview

    // A Coach Session and the outer host Agent read the same overview, and
    // neither receives the wait evidence the coach must not judge by.
    for (const overview of [fromCoach, fromOuter]) {
      expect(overview.metrics).not.toHaveProperty('averageWaitMs')
      for (const row of overview.scenarios) expect(row).not.toHaveProperty('latestWaitMs')
      expect(JSON.stringify(overview)).not.toMatch(/averageWaitMs|latestWaitMs/u)
    }
    // The view's own `@Remote` read is untouched: the tree renders those metrics.
    const fromView = await service.getDeckOverview(DECK)
    expect(fromView?.metrics.averageWaitMs).toBe(1_800)
    expect(fromView?.scenarios.map(row => row.latestWaitMs)).toEqual([1_800, 2_400])
  })

  it('reads one Scenario Card exactly like the view, including ids it does not hold', async () => {
    const { service, tool } = await mount()

    const fromTool = await callTool(tool, {
      action: 'get_scenario_detail',
      deckId: DECK,
      scenarioId: 'sc-02-challenge-assumption',
    }) as ScenarioDetail

    expect(fromTool).toEqual(await service.getScenarioDetail(DECK, 'sc-02-challenge-assumption'))
    expect(fromTool.speakingCards[0]?.sourceRefs.map(ref => ref.tag)).toEqual(['A', 'B', '1'])
    expect(await callTool(tool, { action: 'get_scenario_detail', deckId: DECK, scenarioId: 'missing' })).toBeNull()
    expect(await callTool(tool, { action: 'get_deck_overview', deckId: 'missing-deck' })).toBeNull()
  })

  it('walks attempts through the view default and says when more remain', async () => {
    const seed = Array.from({ length: 25 }, (_, index) => scoredAttempt(
      `attempt-${String(index).padStart(2, '0')}`,
      `2026-01-01T00:${String(index).padStart(2, '0')}:00.000Z`,
      1_000,
      10,
    ))
    const { service, tool } = await mount(seed)

    const bounded = await callTool(tool, { action: 'list_attempts', deckId: DECK }) as {
      attempts: DrillAttemptSummary[]
      truncated: boolean
    }
    const page = await callTool(tool, { action: 'list_attempts', deckId: DECK, limit: 5 }) as {
      attempts: DrillAttemptSummary[]
      truncated: boolean
    }

    expect(bounded.attempts).toHaveLength(20)
    expect(bounded.truncated).toBe(true)
    // The rows are the view's own listing, in its order, cut no further.
    expect(bounded.attempts.map(attempt => attempt.id))
      .toEqual((await service.listAttempts(DECK)).map(attempt => attempt.id))
    expect(bounded.attempts[0]?.id).toBe('attempt-24')
    expect(page.attempts.map(attempt => attempt.id)).toEqual([
      'attempt-24', 'attempt-23', 'attempt-22', 'attempt-21', 'attempt-20',
    ])
    expect(page.truncated).toBe(true)
  })

  it('cold-reads one attempt like the view, without waking a Coach Agent', async () => {
    const { service, tool } = await mount([scoredAttempt('attempt-1', '2026-01-01T01:00:00.000Z', 1_000, 12)])

    const fromTool = await callTool(tool, { action: 'get_attempt_detail', attemptId: 'attempt-1' }) as {
      attempt: DrillAttempt
      followUps: unknown[]
    }
    const fromView = await service.getAttemptDetail('attempt-1')

    expect(fromTool.followUps).toEqual(fromView?.followUps)
    expect(fromTool.attempt.id).toBe(fromView?.attempt.id)
    expect(fromTool.attempt.evaluation).toEqual(fromView?.attempt.evaluation)
    expect(await callTool(tool, { action: 'get_attempt_detail', attemptId: 'missing' })).toBeNull()
  })

  it('never returns the learner\'s timings to an Agent, while the view keeps them', async () => {
    const timed = scoredAttempt('attempt-1', '2026-01-01T01:00:00.000Z', 1_800, 12)
    timed.comprehensionTimeMs = 12_345
    timed.speakingTimeMs = 42_000
    const { service, tool } = await mount([timed])
    const coach = { id: 'coach-attempt-1' }

    const listed = await callTool(tool, { action: 'list_attempts', deckId: DECK }) as {
      attempts: Array<Record<string, unknown>>
    }
    const coachDetail = await callTool(tool, { action: 'get_attempt_detail', attemptId: 'attempt-1' }, coach) as {
      attempt: Record<string, unknown>
    }
    const outerDetail = await callTool(tool, { action: 'get_attempt_detail', attemptId: 'attempt-1' }) as {
      attempt: Record<string, unknown>
    }
    const noted = await callTool(tool, { action: 'update_attempt_note', attemptId: 'attempt-1', note: 'Keep me.' }, coach) as
      Record<string, unknown>

    // A Coach Session and the outer host Agent read through the same projection.
    for (const row of [listed.attempts[0], coachDetail.attempt, outerDetail.attempt, noted]) {
      expect(row).toBeDefined()
      expect(row).not.toHaveProperty('waitTimeMs')
      expect(row).not.toHaveProperty('speakingTimeMs')
      expect(row).not.toHaveProperty('comprehensionTimeMs')
    }
    // The view's own `@Remote` read is untouched: it renders those timings.
    const fromView = await service.getAttemptDetail('attempt-1')
    expect(fromView?.attempt.waitTimeMs).toBe(1_800)
    expect(fromView?.attempt.speakingTimeMs).toBe(42_000)
    expect(fromView?.attempt.comprehensionTimeMs).toBe(12_345)
    expect((await service.listAttempts(DECK))[0]).toMatchObject({ waitTimeMs: 1_800, speakingTimeMs: 42_000 })
  })

  it('bounds one source excerpt at 2000 characters and flags the cut', async () => {
    const { service, tool, workspace } = await mount()
    const deckFile = `${workspace.deckDir}/deck.yaml`
    const original = await readFile(deckFile, 'utf8')
    // A verification note longer than any Agent should receive in one read.
    const longNote = 'synthetic fleet data '.repeat(150)
    await writeFile(deckFile, original.replace(
      'Purely synthetic fixture value for plugin testing; never used in real exam preparation.',
      longNote,
    ), 'utf8')
    await callTool(tool, { action: 'reload_decks' })

    const cut = await callTool(tool, {
      action: 'get_source_excerpt',
      deckId: DECK,
      sourceId: 'ext-1',
    }) as SourceExcerpt

    expect(cut).toEqual(await service.getSourceExcerpt(DECK, 'ext-1'))
    expect(cut.excerpt).toHaveLength(2_000)
    expect(cut.truncated).toBe(true)

    const whole = await callTool(tool, {
      action: 'get_source_excerpt',
      deckId: DECK,
      sourceId: 'src-a',
    }) as SourceExcerpt

    expect(whole.truncated).toBe(false)
    expect(whole.excerpt).toContain('Modular Battery Swapping Depot Study')
    expect(whole.tag).toBe('A')
    expect(whole.kind).toBe('assigned_source')
    expect(await callTool(tool, { action: 'get_source_excerpt', deckId: DECK, sourceId: 'missing' })).toBeNull()
  })
})

  it('derives the same practice metrics the scenario tree shows', async () => {
    const seed = [
      scoredAttempt('attempt-1', '2026-01-01T01:00:00.000Z', 1_000, 12),
      scoredAttempt('attempt-2', '2026-01-01T02:00:00.000Z', 3_000, 3),
      storedAttempt({ id: 'attempt-3', scenarioId: 'sc-02-challenge-assumption', status: 'failed' }),
    ]
    const { service, tool } = await mount(seed)
    const deck = (await service.listDecks()).decks[0]
    if (deck === undefined) throw new Error('the fixture deck did not load')
    const attempts = await service.listAttempts(DECK, ATTEMPT_WINDOW_LIMIT)

    const overview = await callTool(tool, { action: 'get_deck_overview', deckId: DECK }) as DeckOverview
    const tree = deriveTree(deck, attempts, { sort: 'order', hidePracticed: false, activeScenarioId: null })

    // The tool and the tree read different projections of the same records; the
    // numbers a learner sees and an Agent reports must not drift apart.
    const fromView = await service.getDeckOverview(DECK)
    expect(overview.metrics.practiced).toBe(tree.overview.practiced)
    expect(overview.metrics.recentAverageScore).toBe(tree.overview.recentAverageScore)
    expect(fromView?.metrics.averageWaitMs).toBe(tree.overview.averageWaitMs)
    expect(overview.scenarios.map(row => row.id)).toEqual(tree.visible.map(row => row.ref.id))
  })

  it('keeps attempts whose Scenario Card left the deck, newest group first', async () => {
    const snapshot = {
      title: 'Removed scenario',
      stage: 'Stage 1: Critical Text Evaluation',
      latestTurnSpeaker: 'Host / Prompt',
      latestTurnText: 'Let us open Stage 1.',
      latestTurnRevealedText: '',
      interruptedEarly: false,
    }
    const seed = [
      storedAttempt({ id: 'gone-1', scenarioId: 'sc-removed-old', createdAt: '2026-01-01T00:00:00.000Z', scenarioSnapshot: snapshot }),
      storedAttempt({ id: 'gone-2', scenarioId: 'sc-removed-new', createdAt: '2026-01-02T00:00:00.000Z', scenarioSnapshot: snapshot }),
      storedAttempt({ id: 'gone-3', scenarioId: 'sc-removed-new', createdAt: '2026-01-03T00:00:00.000Z', scenarioSnapshot: snapshot }),
    ]
    const { service, tool } = await mount(seed)

    const overview = await callTool(tool, { action: 'get_deck_overview', deckId: DECK }) as DeckOverview

    expect(overview.archived).toEqual([
      { scenarioId: 'sc-removed-new', title: 'Removed scenario', attempts: 2 },
      { scenarioId: 'sc-removed-old', title: 'Removed scenario', attempts: 1 },
    ])
    expect((await service.getDeckOverview(DECK))?.archived).toEqual(overview.archived)
  })

describe('gd_practice note writes and authority', () => {
  it('stores a review note through the same operation the view calls', async () => {
    const { service, tool } = await mount([scoredAttempt('attempt-1', '2026-01-01T01:00:00.000Z', 1_000, 12)])
    const note = 'Anchor the swap case on substation headroom.'

    const fromTool = await callTool(tool, { action: 'update_attempt_note', attemptId: 'attempt-1', note }) as DrillAttempt
    const fromRemote = await service.updateAttemptNote('attempt-1', note)

    expect(fromTool.id).toBe(fromRemote.id)
    expect(fromTool.userNote).toBe(note)
    expect(fromRemote.userNote).toBe(note)
    // The write is in storage, which is what the view re-reads after its own call.
    expect((await service.getAttemptDetail('attempt-1'))?.attempt.userNote).toBe(note)

    const cleared = await callTool(tool, { action: 'update_attempt_note', attemptId: 'attempt-1', note: '' })
    expect((cleared as DrillAttempt).userNote).toBeUndefined()
    expect((await service.getAttemptDetail('attempt-1'))?.attempt.userNote).toBeUndefined()
  })

  it('refuses a note write with no note instead of erasing the stored one', async () => {
    const { service, tool } = await mount([scoredAttempt('attempt-1', '2026-01-01T01:00:00.000Z', 1_000, 12)])
    await callTool(tool, { action: 'update_attempt_note', attemptId: 'attempt-1', note: 'Keep me.' })

    expect(await failureOf(() => callTool(tool, { action: 'update_attempt_note', attemptId: 'attempt-1' })))
      .toBe("update_attempt_note requires 'note'; an empty string clears it")
    expect((await service.getAttemptDetail('attempt-1'))?.attempt.userNote).toBe('Keep me.')
  })

  it('keeps deck reloads with the outer host Agent, not with any subagent Session', async () => {
    const headers = new Map<string, { header: { origin?: 'subagent' } }>([
      ['subagent-session', { header: { origin: 'subagent' } }],
      ['outer-session', { header: {} }],
    ])
    const { tool } = await mount([], { sessions: { get: id => headers.get(id) } })

    await expect(callTool(tool, { action: 'reload_decks' }, { id: 'subagent-session' }))
      .rejects.toThrow(ACTION_FORBIDDEN)
    expect((await callTool(tool, { action: 'reload_decks' }, { id: 'outer-session' }) as DeckCatalog).decks)
      .toHaveLength(1)
  })

  it('keeps a Coach session to the attempt it is coaching and away from a deck reload', async () => {
    const { service, tool } = await mount([
      scoredAttempt('attempt-1', '2026-01-01T01:00:00.000Z', 1_000, 12),
      scoredAttempt('attempt-2', '2026-01-01T02:00:00.000Z', 1_000, 9),
    ])
    const ownCoach = { id: 'coach-attempt-1' }

    // Reading stays open: the Coach Agent is the one asked to coach this attempt.
    const catalog = await callTool(tool, { action: 'list_decks' }, ownCoach) as DeckCatalog
    expect(catalog.decks.map(deck => deck.id)).toEqual([DECK])
    const otherDetail = await callTool(tool, { action: 'get_attempt_detail', attemptId: 'attempt-2' }, ownCoach) as {
      attempt: { id: string }
      followUps: unknown[]
    }
    expect(otherDetail.attempt.id).toBe('attempt-2')
    expect(otherDetail.followUps).toEqual([])

    const own = await callTool(tool, { action: 'update_attempt_note', attemptId: 'attempt-1', note: 'My line to reuse.' }, ownCoach)
    expect((own as DrillAttempt).userNote).toBe('My line to reuse.')

    await expect(callTool(tool, { action: 'update_attempt_note', attemptId: 'attempt-2', note: 'Not mine.' }, ownCoach))
      .rejects.toThrow(ATTEMPT_FORBIDDEN)
    // The refused write left the other attempt untouched.
    expect((await service.getAttemptDetail('attempt-2'))?.attempt.userNote).toBeUndefined()

    await expect(callTool(tool, { action: 'reload_decks' }, ownCoach)).rejects.toThrow(ACTION_FORBIDDEN)

    // The outer host Agent keeps the full surface.
    const outer = await callTool(tool, { action: 'update_attempt_note', attemptId: 'attempt-2', note: 'Outer note.' })
    expect((outer as DrillAttempt).userNote).toBe('Outer note.')
    expect((await callTool(tool, { action: 'reload_decks' }) as DeckCatalog).decks).toHaveLength(1)
  })

  it('fails with the same reason the view operation fails with', async () => {
    const { service, tool } = await mount([scoredAttempt('attempt-1', '2026-01-01T01:00:00.000Z', 1_000, 12)])
    const tooLong = 'x'.repeat(4_001)

    const remoteFailure = await failureOf(() => service.updateAttemptNote('attempt-1', tooLong))
    const toolFailure = await failureOf(() => callTool(tool, { action: 'update_attempt_note', attemptId: 'attempt-1', note: tooLong }))

    expect(toolFailure).toBe(NOTE_TOO_LONG)
    expect(toolFailure).toBe(remoteFailure)

    expect(await failureOf(() => callTool(tool, { action: 'update_attempt_note', attemptId: 'missing', note: 'x' })))
      .toBe(await failureOf(() => service.updateAttemptNote('missing', 'x')))
  })
})

describe('gd_practice tool surface', () => {
  it('registers one action-dispatched tool with the safe actions only', async () => {
    const { registry } = await mount()
    const definition = definitionOf(registry, 'gd_practice')

    const parameters = definition.parameters as {
      properties: Record<string, { enum?: readonly string[] }>
      required?: readonly string[]
    }
    expect(Object.keys(parameters.properties)).toEqual([
      'action', 'deckId', 'scenarioId', 'sourceId', 'attemptId', 'note', 'limit',
    ])
    expect(parameters.required).toEqual(['action'])
    expect(parameters.properties.action?.enum).toEqual([...GD_PRACTICE_ACTIONS])
    expect([...GD_PRACTICE_ACTIONS]).toEqual([
      'list_decks',
      'reload_decks',
      'get_deck_overview',
      'get_scenario_detail',
      'get_source_excerpt',
      'list_attempts',
      'get_attempt_detail',
      'update_attempt_note',
    ])
    // User-only operations are absent from the whole model-facing schema, so no
    // argument value can reach them: the registry rejects such a call before any
    // body runs.
    expect(JSON.stringify(definition.parameters)).not.toMatch(
      /submit|retry|follow_?up|release|delete/iu,
    )
    for (const action of [
      'submitDrillAttempt', 'retryDrillAttempt', 'sendFollowUp', 'releaseAttemptHandle', 'deleteDrillAttempt',
    ]) {
      expect(await failureOf(() => callTool(definition, { action }))).toMatch(/invalid arguments/u)
    }
    // One action per call still names the parameter it cannot run without.
    expect(await failureOf(() => callTool(definition, { action: 'get_deck_overview' })))
      .toBe("get_deck_overview requires 'deckId'")
    expect(await failureOf(() => callTool(definition, { action: 'get_scenario_detail', deckId: DECK })))
      .toBe("get_scenario_detail requires 'scenarioId'")
  })
})
