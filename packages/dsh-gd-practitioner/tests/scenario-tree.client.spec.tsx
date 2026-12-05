// @vitest-environment jsdom
/**
 * Client seam for the scenario tree: the readiness overview, the four sort
 * orders, the practiced-card filter, the score icons, the Level 2 attempt rows
 * with their guarded deletion, the archived group, and multi-view sync.
 *
 * Only the Host port is a fixture: the deck data is authored here, and every
 * assertion goes through the rendered `<ScenarioDrillView />`.
 */
import { act, cleanup, fireEvent, render, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ScenarioDrillView } from '../src/client/ScenarioDrillView.js'
import type { DrillTranslate, GdPracticePort, RemoteResultLike } from '../src/client/remote-port.js'
import { summarizeAttempt } from '../src/host/attempt-sync.js'
import type {
  DeckCatalog,
  DeckSummary,
  DrillAttempt,
  DrillStoreEvent,
  ScenarioDetail,
} from '../src/shared/contract.js'
import en from '../locale/en.json'
import zh from '../locale/zh.json'

const DECK = 'tree-deck'

/** Translate through the real dictionaries so a missing key fails the assertion. */
function translator(locale: 'en' | 'zh' = 'en'): DrillTranslate {
  const dictionary: Record<string, string> = locale === 'en' ? en.messages : zh.messages
  return (key, params) => {
    const template = dictionary[key] ?? key
    return template.replace(/\{(\w+)\}/gu, (match, name: string) => String(params?.[name] ?? match))
  }
}

const ok = <T,>(value: T): Promise<RemoteResultLike<T>> => Promise.resolve({ ok: true, value })

/** One scenario as this test authors it, independent of any fixture file. */
interface ScenarioSpec {
  id: string
  order: number
  title: string
  stage: string
  likelihood: number
}

/** A deck built from authored specs, with a matching detail per scenario. */
function buildDeck(
  specs: readonly ScenarioSpec[],
  options: { maxTotalScore?: number; stages?: Array<{ id: string; label: string }> } = {},
): { deck: DeckSummary; catalog: DeckCatalog; details: Map<string, ScenarioDetail> } {
  const stageIds = [...new Set(specs.map(spec => spec.stage))]
  const stages = options.stages ?? stageIds.map(id => ({ id, label: `Stage ${id}` }))
  const deck: DeckSummary = {
    id: DECK,
    title: 'Authored Tree Deck',
    cardLanguage: 'en',
    strictExamLanguage: true,
    stages: stages.map(stage => ({ ...stage, description: '' })),
    scenarios: specs.map(spec => ({
      id: spec.id,
      order: spec.order,
      title: spec.title,
      stage: spec.stage,
      likelihood: spec.likelihood,
    })),
    rubric: { maxTotalScore: options.maxTotalScore ?? 15 },
  }
  const details = new Map<string, ScenarioDetail>()
  for (const spec of specs) {
    details.set(`${DECK}/${spec.id}`, {
      deckId: DECK,
      id: spec.id,
      order: spec.order,
      title: spec.title,
      stage: spec.stage,
      sourcePerspective: 'core',
      likelihood: spec.likelihood,
      background: `${spec.title} background.`,
      priorTurns: [],
      latestTurn: { speaker: 'Chen', text: 'Let us compare the two routes.' },
      speakingCards: [],
    })
  }
  return {
    deck,
    catalog: { decksRoot: '/local-prep', decks: [deck], warnings: [] },
    details,
  }
}

/** One stored attempt; timings and evaluation are what the tree renders. */
function attemptOf(overrides: Partial<DrillAttempt> = {}): DrillAttempt {
  return {
    id: 'attempt-1',
    deckId: DECK,
    scenarioId: 'a',
    parentSessionId: 'outer-session',
    scenarioSnapshot: {
      title: 'Scenario A',
      stage: 'Stage stage1',
      latestTurnSpeaker: 'Chen',
      latestTurnText: 'Let us compare the two routes.',
      latestTurnRevealedText: '',
      interruptedEarly: false,
    },
    status: 'completed',
    createdAt: '2026-01-01T00:00:00.000Z',
    lastActiveAt: '2026-01-01T00:00:00.000Z',
    waitTimeMs: 1_800,
    speakingTimeMs: 42_000,
    inputMode: 'text',
    editedTranscript: 'A hybrid rollout by substation headroom.',
    sessionId: 'coach-session',
    followUpCount: 0,
    ...overrides,
  }
}

/** A scored evaluation whose dimensions add up to `score`. */
function evaluationOf(score: number): NonNullable<DrillAttempt['evaluation']> {
  return {
    overallSummary: 'Solid.',
    dimensions: [
      { key: 'content', label: 'Content', score, comment: '' },
      { key: 'language', label: 'Language', comment: 'not scored' },
    ],
    rawMarkdown: '## Overall\nSolid.',
  }
}

/** Wake-up signal shared by the fake Host stream. */
class ChangeFeed {
  private version = 0
  private reloads = 0
  private readonly listeners = new Set<() => void>()

  bump(): void {
    this.version += 1
    this.wake()
  }

  bumpReload(): void {
    this.reloads += 1
    this.wake()
  }

  get reloadCount(): number {
    return this.reloads
  }

  async *follow(
    deckId: string,
    snapshot: () => Array<ReturnType<typeof summarizeAttempt>>,
    signal: AbortSignal,
  ): AsyncIterable<DrillStoreEvent> {
    let version = -1
    let reloads = this.reloads
    while (!signal.aborted) {
      if (version !== this.version) {
        version = this.version
        yield { kind: 'attempts', deckId, attempts: snapshot() }
      }
      if (reloads !== this.reloads) {
        reloads = this.reloads
        yield { kind: 'reload', deckId }
      }
      await this.wait(version, reloads, signal)
    }
  }

  private async wait(version: number, reloads: number, signal: AbortSignal): Promise<void> {
    if (version !== this.version || reloads !== this.reloads || signal.aborted) return
    await new Promise<void>((resolve) => {
      const done = (): void => {
        this.listeners.delete(done)
        signal.removeEventListener('abort', done)
        resolve()
      }
      this.listeners.add(done)
      signal.addEventListener('abort', done, { once: true })
    })
  }

  private wake(): void {
    for (const listener of [...this.listeners]) listener()
  }
}

/**
 * In-memory Host for the tree seam: one shared record set, and a change stream
 * that behaves like the real `followStore` (snapshot first, then one per write).
 */
class SharedHost {
  readonly feed = new ChangeFeed()
  readonly deletes: string[] = []
  readonly port: GdPracticePort
  private attempts: DrillAttempt[] = []

  constructor(
    public catalog: DeckCatalog,
    private readonly details: Map<string, ScenarioDetail>,
  ) {
    this.port = {
      listDecks: () => ok(this.catalog),
      reloadDecks: () => {
        this.feed.bumpReload()
        return ok(this.catalog)
      },
      getScenarioDetail: (deckId, scenarioId) =>
        ok(this.details.get(`${deckId}/${scenarioId}`) ?? null),
      getPreferences: () => ok({ speechProviderId: null, defaultWpm: 150 }),
      submitDrillAttempt: () => Promise.reject(new Error('the tree tests never submit')),
      retryDrillAttempt: () => Promise.reject(new Error('the tree tests never retry')),
      followAttemptStream: () => (async function* empty() { /* the tree owns no review stream */ })(),
      listAttempts: (deckId, limit) => ok(this.snapshot(deckId).slice(0, limit ?? 20)),
      deleteDrillAttempt: (attemptId) => {
        this.deletes.push(attemptId)
        const before = this.attempts.length
        this.attempts = this.attempts.filter(attempt => attempt.id !== attemptId)
        const removed = this.attempts.length !== before
        if (removed) this.feed.bump()
        return ok(removed)
      },
      followStore: (deckId, signal) =>
        this.feed.follow(deckId, () => this.snapshot(deckId), signal),
      getAttemptDetail: () => Promise.reject(new Error('the tree tests never cold-read')),
      sendFollowUp: () => (async function* empty() { /* the tree owns no follow-up */ })(),
      releaseAttemptHandle: () => Promise.reject(new Error('the tree tests never release')),
      updateAttemptNote: () => Promise.reject(new Error('the tree tests never note')),
    }
  }

  /** Add one stored attempt and notify every mounted view. */
  add(attempt: DrillAttempt): void {
    this.attempts.push(attempt)
    this.feed.bump()
  }

  /** Replace the deck the Host serves, as a disk edit plus reload would. */
  serve(next: DeckCatalog): void {
    this.catalog = next
    this.feed.bumpReload()
  }

  private snapshot(deckId: string): ReturnType<typeof summarizeAttempt>[] {
    return this.attempts
      .filter(attempt => attempt.deckId === deckId)
      .map(summarizeAttempt)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
  }
}

/** Let every port promise and its effects settle. */
async function flush(): Promise<void> {
  for (let turn = 0; turn < 6; turn += 1) {
    await act(async () => { await Promise.resolve() })
  }
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

/** Render one view over the shared Host and wait for its first snapshot. */
async function renderView(host: SharedHost, locale: 'en' | 'zh' = 'en') {
  const view = render(<ScenarioDrillView t={translator(locale)} port={host.port} />)
  await flush()
  return view
}

/** Level 1 rows of one tree, in display order. */
function rowIds(scope: HTMLElement): string[] {
  return [...scope.querySelectorAll<HTMLElement>('[data-testid="gd-scenario-row"]')]
    .map(row => row.dataset['scenarioId'] ?? '')
}

/** Level 2 attempt rows of one tree, in display order. */
function attemptIds(scope: HTMLElement): string[] {
  return [...scope.querySelectorAll<HTMLElement>('[data-testid="gd-attempt-row"]')]
    .map(row => row.dataset['attemptId'] ?? '')
}

/** The row of one scenario inside one tree. */
function rowOf(scope: HTMLElement, scenarioId: string): HTMLElement {
  const row = scope.querySelector<HTMLElement>(
    `[data-testid="gd-scenario-row"][data-scenario-id="${scenarioId}"]`,
  )
  if (row === null) throw new Error(`no scenario row ${scenarioId}`)
  return row
}

/** The list item holding one scenario row and its attempt toggle. */
function itemOf(scope: HTMLElement, scenarioId: string): HTMLElement {
  const item = rowOf(scope, scenarioId).closest('li')
  if (item === null) throw new Error(`no scenario item ${scenarioId}`)
  return item
}

/** The three-stage deck the sort tests drive. */
function threeScenarioDeck(): ReturnType<typeof buildDeck> {
  return buildDeck([
    { id: 'a', order: 1, title: 'Scenario A', stage: 'stage1', likelihood: 2 },
    { id: 'b', order: 2, title: 'Scenario B', stage: 'stage1', likelihood: 5 },
    { id: 'c', order: 3, title: 'Scenario C', stage: 'stage1', likelihood: 3 },
    { id: 'd', order: 4, title: 'Scenario D', stage: 'stage2', likelihood: 4 },
  ])
}

describe('Scenario tree readiness overview', () => {
  it('derives practiced count, average wait, and the recent-5 score in memory', async () => {
    const { catalog, details } = buildDeck([
      { id: 'a', order: 1, title: 'Scenario A', stage: 'stage1', likelihood: 5 },
      { id: 'b', order: 2, title: 'Scenario B', stage: 'stage1', likelihood: 4 },
    ])
    const host = new SharedHost(catalog, details)
    host.add(attemptOf({
      id: 'a-1',
      scenarioId: 'a',
      waitTimeMs: 1_800,
      createdAt: '2026-01-01T00:00:00.000Z',
      evaluation: evaluationOf(12),
    }))
    host.add(attemptOf({
      id: 'b-1',
      scenarioId: 'b',
      waitTimeMs: 3_000,
      createdAt: '2026-01-02T00:00:00.000Z',
      evaluation: evaluationOf(6),
    }))
    host.add(attemptOf({
      id: 'b-2',
      scenarioId: 'b',
      status: 'failed',
      waitTimeMs: 3_000,
      createdAt: '2026-01-03T00:00:00.000Z',
    }))
    host.add(attemptOf({
      id: 'orphan-1',
      scenarioId: 'gone',
      waitTimeMs: 3_000,
      createdAt: '2025-12-31T00:00:00.000Z',
      evaluation: evaluationOf(3),
    }))
    const view = await renderView(host)

    expect(within(view.container).getByTestId('gd-metric-practiced').textContent)
      .toBe('Practiced 2/2')
    const wait = within(view.container).getByTestId('gd-metric-wait')
    // (1800 + 3000 + 3000) / 3 = 2600 ms, over the two-second pace.
    expect(wait.textContent).toBe('Avg wait 2.6s')
    expect(wait.getAttribute('data-band')).toBe('amber')
    // The latest five scored attempts: 12, 6, and 3 average to 7.
    expect(within(view.container).getByTestId('gd-metric-score').textContent).toBe('Last 5 7/15')
  })

  it('turns the wait metric green at exactly the two-second pace', async () => {
    const { catalog, details } = buildDeck([
      { id: 'a', order: 1, title: 'Scenario A', stage: 'stage1', likelihood: 5 },
    ])
    const host = new SharedHost(catalog, details)
    host.add(attemptOf({ scenarioId: 'a', waitTimeMs: 2_000, evaluation: evaluationOf(12) }))
    const view = await renderView(host)

    const wait = within(view.container).getByTestId('gd-metric-wait')
    expect(wait.textContent).toBe('Avg wait 2.0s')
    expect(wait.getAttribute('data-band')).toBe('green')
  })
})

describe('Scenario tree sorting and filtering', () => {
  it('applies all four in-group orders and marks the active one', async () => {
    const { catalog, details } = threeScenarioDeck()
    const host = new SharedHost(catalog, details)
    host.add(attemptOf({
      id: 'a-1', scenarioId: 'a', createdAt: '2026-01-01T00:00:00.000Z',
      lastActiveAt: '2026-01-02T00:00:00.000Z', evaluation: evaluationOf(3),
    }))
    host.add(attemptOf({
      id: 'b-1', scenarioId: 'b', createdAt: '2026-01-02T00:00:00.000Z',
      lastActiveAt: '2026-01-03T00:00:00.000Z', evaluation: evaluationOf(12),
    }))
    host.add(attemptOf({
      id: 'c-1', scenarioId: 'c', createdAt: '2026-01-03T00:00:00.000Z',
      lastActiveAt: '2026-01-04T00:00:00.000Z', evaluation: evaluationOf(8),
    }))
    const view = await renderView(host)
    const tree = within(view.container).getByTestId('gd-tree')

    // Likelihood descending: B(5), C(3), A(2); the unpracticed D follows in its stage.
    expect(rowIds(tree)).toEqual(['b', 'c', 'a', 'd'])
    expect(within(tree).getByRole('button', { name: 'Likelihood' }).getAttribute('aria-pressed')).toBe('true')

    fireEvent.click(within(tree).getByRole('button', { name: 'Deck order' }))
    expect(rowIds(tree)).toEqual(['a', 'b', 'c', 'd'])

    fireEvent.click(within(tree).getByRole('button', { name: 'Weakest' }))
    // Inside the stage group: lowest score first (A 3), then C 8, then B 12.
    expect(rowIds(tree)).toEqual(['a', 'c', 'b', 'd'])

    fireEvent.click(within(tree).getByRole('button', { name: 'Recent' }))
    // Latest practice first: C, B, A; the unpracticed D still follows in its stage.
    expect(rowIds(tree)).toEqual(['c', 'b', 'a', 'd'])
  })

  it('hides practiced rows only after leaving the drilled one, and arrows follow visible rows', async () => {
    const { catalog, details } = buildDeck([
      { id: 'a', order: 1, title: 'Scenario A', stage: 'stage1', likelihood: 5 },
      { id: 'b', order: 2, title: 'Scenario B', stage: 'stage1', likelihood: 4 },
      { id: 'c', order: 3, title: 'Scenario C', stage: 'stage1', likelihood: 3 },
    ])
    const host = new SharedHost(catalog, details)
    host.add(attemptOf({ id: 'a-1', scenarioId: 'a', evaluation: evaluationOf(12) }))
    host.add(attemptOf({ id: 'b-1', scenarioId: 'b', evaluation: evaluationOf(9) }))
    const view = await renderView(host)
    const tree = within(view.container).getByTestId('gd-tree')

    fireEvent.click(within(tree).getByRole('switch', { name: 'Hide practiced' }))
    // A is the drilled card, so it stays; the practiced B is hidden.
    expect(rowIds(tree)).toEqual(['a', 'c'])

    fireEvent.keyDown(within(view.container).getByTestId('gd-drill'), { key: 'ArrowRight' })
    await flush()
    // Once A is left behind it hides, leaving C as the only visible row.
    expect(rowIds(tree)).toEqual(['c'])

    fireEvent.keyDown(within(view.container).getByTestId('gd-drill'), { key: 'ArrowLeft' })
    await flush()
    expect(within(view.container).getByTestId('gd-detail').textContent).toContain('Scenario C background.')

    fireEvent.click(within(tree).getByRole('switch', { name: 'Hide practiced' }))
    expect(rowIds(tree)).toEqual(['a', 'b', 'c'])
  })
})

describe('Scenario tree score icons', () => {
  it('scales each pie against the deck maximum and hollows out unpracticed cards', async () => {
    const { catalog, details } = buildDeck([
      { id: 'a', order: 1, title: 'Scenario A', stage: 'stage1', likelihood: 5 },
      { id: 'b', order: 2, title: 'Scenario B', stage: 'stage1', likelihood: 4 },
      { id: 'c', order: 3, title: 'Scenario C', stage: 'stage1', likelihood: 3 },
    ], { maxTotalScore: 20 })
    const host = new SharedHost(catalog, details)
    // 13/20 is 65%: amber only when the deck's own maximum is used.
    host.add(attemptOf({ id: 'a-1', scenarioId: 'a', evaluation: evaluationOf(13) }))
    // 4/20 is 20%: red.
    host.add(attemptOf({ id: 'c-1', scenarioId: 'c', evaluation: evaluationOf(4) }))
    const view = await renderView(host)
    const tree = within(view.container).getByTestId('gd-tree')

    const pieOf = (scenarioId: string): HTMLElement =>
      within(rowOf(tree, scenarioId)).getByTestId('gd-score-pie')
    expect(pieOf('a').getAttribute('data-band')).toBe('amber')
    expect(pieOf('a').getAttribute('aria-label')).toBe('Score 13 of 20')
    expect(pieOf('c').getAttribute('data-band')).toBe('red')
    expect(pieOf('b').getAttribute('data-band')).toBe('none')
    expect(within(rowOf(tree, 'b')).getByTestId('gd-score-hollow')).toBeDefined()
  })

  it('keeps the last scored total when a newer attempt is still unscored', async () => {
    const { catalog, details } = buildDeck([
      { id: 'a', order: 1, title: 'Scenario A', stage: 'stage1', likelihood: 5 },
      { id: 'b', order: 2, title: 'Scenario B', stage: 'stage1', likelihood: 4 },
    ])
    const host = new SharedHost(catalog, details)
    host.add(attemptOf({ id: 'a-1', scenarioId: 'a', evaluation: evaluationOf(3) }))
    host.add(attemptOf({
      id: 'a-2',
      scenarioId: 'a',
      status: 'submitting',
      waitTimeMs: 900,
      createdAt: '2026-01-02T00:00:00.000Z',
    }))
    host.add(attemptOf({
      id: 'b-1',
      scenarioId: 'b',
      createdAt: '2026-01-02T00:00:00.000Z',
      evaluation: evaluationOf(9),
    }))
    const view = await renderView(host)
    const tree = within(view.container).getByTestId('gd-tree')

    // A retry in flight must not hollow out a practiced card.
    expect(within(rowOf(tree, 'a')).getByTestId('gd-score-pie').getAttribute('data-band')).toBe('red')
    expect(within(rowOf(tree, 'a')).getByTestId('gd-score-pie').getAttribute('aria-label'))
      .toBe('Score 3 of 15')
    expect(rowOf(tree, 'a').textContent).toContain('3/15')
    // The wait still comes from the newest attempt of any status.
    expect(rowOf(tree, 'a').textContent).toContain('wait 0.9s')

    // Weakest ranks the scored total, so the unscored retry cannot outrank a 9.
    fireEvent.click(within(tree).getByRole('button', { name: 'Weakest' }))
    expect(rowIds(tree)).toEqual(['a', 'b'])
  })

  it('keeps a zero score visible as a red ring rather than an empty pie', async () => {
    const { catalog, details } = buildDeck([
      { id: 'a', order: 1, title: 'Scenario A', stage: 'stage1', likelihood: 5 },
    ])
    const host = new SharedHost(catalog, details)
    host.add(attemptOf({ scenarioId: 'a', evaluation: evaluationOf(0) }))
    const view = await renderView(host)
    const pie = within(rowOf(within(view.container).getByTestId('gd-tree'), 'a'))
      .getByTestId('gd-score-pie')

    expect(pie.getAttribute('data-band')).toBe('red')
    expect(within(pie).getByTestId('gd-score-zero')).toBeDefined()
    expect(pie.getAttribute('aria-label')).toBe('Score 0 of 15')
  })

  it('renders the row metadata: likelihood, attempt count, latest wait, latest score', async () => {
    const { catalog, details } = buildDeck([
      { id: 'a', order: 1, title: 'Scenario A', stage: 'stage1', likelihood: 4 },
    ])
    const host = new SharedHost(catalog, details)
    host.add(attemptOf({ id: 'a-1', scenarioId: 'a', waitTimeMs: 1_800, evaluation: evaluationOf(12) }))
    host.add(attemptOf({
      id: 'a-2',
      scenarioId: 'a',
      waitTimeMs: 2_400,
      createdAt: '2026-01-02T00:00:00.000Z',
      evaluation: evaluationOf(9),
    }))
    const view = await renderView(host)
    const row = rowOf(within(view.container).getByTestId('gd-tree'), 'a')

    expect(row.textContent).toContain('L4')
    expect(row.textContent).toContain('2 runs')
    // The latest wait and score, not the first attempt's.
    expect(row.textContent).toContain('wait 2.4s')
    expect(row.textContent).toContain('9/15')
  })
})

describe('Scenario tree attempt rows and deletion', () => {
  it('expands the active scenario newest first, and deletes only after confirmation', async () => {
    const { catalog, details } = buildDeck([
      { id: 'a', order: 1, title: 'Scenario A', stage: 'stage1', likelihood: 5 },
      { id: 'b', order: 2, title: 'Scenario B', stage: 'stage1', likelihood: 4 },
    ])
    const host = new SharedHost(catalog, details)
    host.add(attemptOf({
      id: 'a-older', scenarioId: 'a', createdAt: '2026-01-01T00:00:00.000Z',
      evaluation: evaluationOf(9),
    }))
    host.add(attemptOf({
      id: 'a-newer', scenarioId: 'a', createdAt: '2026-01-02T00:00:00.000Z',
      waitTimeMs: 2_400, speakingTimeMs: 31_000, evaluation: evaluationOf(12),
    }))
    host.add(attemptOf({ id: 'b-1', scenarioId: 'b' }))
    const view = await renderView(host)
    const tree = within(view.container).getByTestId('gd-tree')

    // Only the drilled scenario auto-expands, newest attempt first.
    expect(attemptIds(tree)).toEqual(['a-newer', 'a-older'])
    const newer = tree.querySelector<HTMLElement>('[data-attempt-id="a-newer"]')
    expect(newer?.textContent).toContain('wait 2.4s')
    expect(newer?.textContent).toContain('spoke 31.0s')
    expect(newer?.textContent).toContain('12/15')

    fireEvent.click(within(newer as HTMLElement).getByRole('button', { name: 'Delete attempt' }))
    const dialog = within(tree).getByRole('dialog')
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    // The safe action owns the initial focus, and escape closes without deleting.
    expect(document.activeElement?.textContent).toBe('Cancel')
    fireEvent.keyDown(dialog, { key: 'Escape' })
    expect(within(tree).queryByRole('dialog')).toBeNull()
    expect(host.deletes).toEqual([])

    // Tabbing off the last action wraps back to the first: focus stays trapped.
    fireEvent.click(within(newer as HTMLElement).getByRole('button', { name: 'Delete attempt' }))
    const reopened = within(tree).getByRole('dialog')
    const deleteButton = within(reopened).getByRole('button', { name: 'Delete' })
    deleteButton.focus()
    fireEvent.keyDown(reopened, { key: 'Tab' })
    expect(document.activeElement?.textContent).toBe('Cancel')
    fireEvent.keyDown(reopened, { key: 'Tab', shiftKey: true })
    expect(document.activeElement?.textContent).toBe('Delete')

    fireEvent.click(deleteButton)
    await flush()
    expect(host.deletes).toEqual(['a-newer'])
    expect(attemptIds(tree)).toEqual(['a-older'])
    expect(within(view.container).getByTestId('gd-metric-practiced').textContent).toBe('Practiced 2/2')
    expect(within(view.container).getByTestId('gd-metric-score').textContent).toBe('Last 5 9/15')
    // The last completed attempt leaves the deck's readiness, immediately.
    const older = tree.querySelector<HTMLElement>('[data-attempt-id="a-older"]')
    fireEvent.click(within(older as HTMLElement).getByRole('button', { name: 'Delete attempt' }))
    fireEvent.click(within(within(view.container).getByRole('dialog')).getByRole('button', { name: 'Delete' }))
    await flush()
    expect(attemptIds(tree)).toEqual([])
    expect(within(view.container).getByTestId('gd-metric-practiced').textContent).toBe('Practiced 1/2')
    expect(within(view.container).getByTestId('gd-metric-score').textContent).toBe('—')
    // The drilled card keeps its place and its detail.
    expect(within(view.container).getByTestId('gd-detail').textContent).toContain('Scenario A background.')
  })

  it('collapses a scenario row manually and expands another one', async () => {
    const { catalog, details } = buildDeck([
      { id: 'a', order: 1, title: 'Scenario A', stage: 'stage1', likelihood: 5 },
      { id: 'b', order: 2, title: 'Scenario B', stage: 'stage1', likelihood: 4 },
    ])
    const host = new SharedHost(catalog, details)
    host.add(attemptOf({ id: 'a-1', scenarioId: 'a' }))
    host.add(attemptOf({ id: 'b-1', scenarioId: 'b' }))
    const view = await renderView(host)
    const tree = within(view.container).getByTestId('gd-tree')

    expect(attemptIds(tree)).toEqual(['a-1'])
    fireEvent.click(within(itemOf(tree, 'a')).getByRole('button', { name: 'Drill attempts' }))
    expect(attemptIds(tree)).toEqual([])

    fireEvent.click(within(itemOf(tree, 'b')).getByRole('button', { name: 'Drill attempts' }))
    expect(attemptIds(tree)).toEqual(['b-1'])

    // Selecting B expands it and collapses the scenario it left.
    fireEvent.click(rowOf(tree, 'b'))
    await flush()
    expect(attemptIds(tree)).toEqual(['b-1'])
  })
})

describe('Scenario tree archived scenarios', () => {
  it('keeps attempts whose scenario left the deck in a collapsible group', async () => {
    const { catalog, details } = buildDeck([
      { id: 'a', order: 1, title: 'Scenario A', stage: 'stage1', likelihood: 5 },
    ])
    const host = new SharedHost(catalog, details)
    host.add(attemptOf({
      id: 'gone-1',
      scenarioId: 'gone',
      scenarioSnapshot: {
        title: 'Retired scenario',
        stage: 'Stage stage2',
        latestTurnSpeaker: 'Chen',
        latestTurnText: 'A retired turn.',
        latestTurnRevealedText: '',
        interruptedEarly: false,
      },
      evaluation: evaluationOf(11),
    }))
    const view = await renderView(host)
    const tree = within(view.container).getByTestId('gd-tree')

    // Collapsed by default.
    expect(within(tree).queryByTestId('gd-archived-row')).toBeNull()

    fireEvent.click(within(tree).getByRole('button', { name: 'Archived Scenarios' }))
    const archived = within(tree).getByTestId('gd-archived-row')
    expect(archived.textContent).toContain('Retired scenario')
    expect(archived.textContent).toContain('1 runs')

    fireEvent.click(archived)
    await flush()
    expect(archived.getAttribute('aria-current')).toBe('true')
    expect(within(view.container).getByTestId('gd-archived-pane').textContent)
      .toContain('no longer in the deck')
  })
})

describe('Scenario tree live sync across views', () => {
  it('shares attempt changes and reloads while keeping drill timers per view', async () => {
    vi.useFakeTimers()
    window.localStorage.clear()
    const { catalog, details } = buildDeck([
      { id: 'a', order: 1, title: 'Scenario A', stage: 'stage1', likelihood: 5 },
    ])
    const host = new SharedHost(catalog, details)
    host.add(attemptOf({ id: 'a-1', scenarioId: 'a', evaluation: evaluationOf(12) }))
    const first = await renderView(host)
    const second = await renderView(host)

    expect(attemptIds(within(first.container).getByTestId('gd-tree'))).toEqual(['a-1'])
    expect(attemptIds(within(second.container).getByTestId('gd-tree'))).toEqual(['a-1'])

    // One tab's new attempt reaches the other without a manual refresh.
    host.add(attemptOf({
      id: 'a-2',
      scenarioId: 'a',
      createdAt: '2026-01-02T00:00:00.000Z',
      evaluation: evaluationOf(9),
    }))
    await flush()
    expect(attemptIds(within(first.container).getByTestId('gd-tree'))).toEqual(['a-2', 'a-1'])
    expect(attemptIds(within(second.container).getByTestId('gd-tree'))).toEqual(['a-2', 'a-1'])
    // A completed evaluation immediately moves the recent-score metric in both views.
    expect(within(first.container).getByTestId('gd-metric-score').textContent).toBe('Last 5 10.5/15')
    expect(within(second.container).getByTestId('gd-metric-score').textContent).toBe('Last 5 10.5/15')

    // A deletion requested by the first view removes the row for both.
    const attemptRow = within(first.container).getByTestId('gd-tree')
      .querySelector<HTMLElement>('[data-attempt-id="a-2"]')
    fireEvent.click(within(attemptRow as HTMLElement).getByRole('button', { name: 'Delete attempt' }))
    fireEvent.click(within(within(first.container).getByRole('dialog')).getByRole('button', { name: 'Delete' }))
    await flush()
    expect(attemptIds(within(first.container).getByTestId('gd-tree'))).toEqual(['a-1'])
    expect(attemptIds(within(second.container).getByTestId('gd-tree'))).toEqual(['a-1'])

    // A deck reload in one tab re-reads the deck in the other.
    const grown = buildDeck([
      { id: 'a', order: 1, title: 'Scenario A', stage: 'stage1', likelihood: 5 },
      { id: 'b', order: 2, title: 'Scenario B', stage: 'stage2', likelihood: 4 },
    ])
    host.serve(grown.catalog)
    await flush()
    expect(rowIds(within(second.container).getByTestId('gd-tree'))).toContain('b')
    fireEvent.click(within(first.container).getByRole('button', { name: 'Reload decks' }))
    await flush()
    expect(rowIds(within(first.container).getByTestId('gd-tree'))).toEqual(['a', 'b'])

    // Timers stay inside the tab that runs them.
    const drill = within(first.container).getByTestId('gd-drill')
    fireEvent.click(within(first.container).getByTestId('gd-primary'))
    fireEvent.click(within(first.container).getByTestId('gd-skip-reveal'))
    expect(within(first.container).getByTestId('gd-timer').textContent).toBe('0.0s')
    for (let elapsed = 0; elapsed < 2_100; elapsed += 1) {
      act(() => { vi.advanceTimersByTime(1) })
    }
    expect(within(first.container).getByTestId('gd-timer').textContent).toBe('2.1s')
    expect(within(second.container).getByTestId('gd-timer').textContent).toBe('0.0s')
    expect(drill.getAttribute('data-phase')).toBe('waiting')
  })
})
