// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ScenarioDrillView } from '../src/client/ScenarioDrillView.js'
import type { DrillTranslate, GdPracticePort, RemoteResultLike } from '../src/client/remote-port.js'
import { loadDecks } from '../src/host/deck-loader.js'
import type {
  AttemptDetail,
  AttemptStreamEvent,
  DeckCatalog,
  DrillAttempt,
  DrillSubmissionInput,
  FollowUpStreamEvent,
  ScenarioDetail,
} from '../src/shared/contract.js'
import en from '../locale/en.json'
import zh from '../locale/zh.json'
import { createFixtureWorkspace, createNodeDeckFs, type FixtureWorkspace } from './support/fixture-decks.js'

/** Translate through the real dictionaries so a missing key fails the assertion. */
function translator(locale: 'en' | 'zh'): DrillTranslate {
  const dictionary: Record<string, string> = locale === 'en' ? en.messages : zh.messages
  return (key, params) => {
    const template = dictionary[key] ?? key
    return template.replace(/\{(\w+)\}/gu, (match, name: string) => String(params?.[name] ?? match))
  }
}

const ok = <T,>(value: T): Promise<RemoteResultLike<T>> => Promise.resolve({ ok: true, value })

/** One attempt record the fake Host hands back. */
function attemptRecord(overrides: Partial<DrillAttempt> = {}): DrillAttempt {
  return {
    id: 'attempt-1',
    deckId: 'sample-deck',
    scenarioId: 'sc-01-opening-summary',
    parentSessionId: 'outer-session',
    scenarioSnapshot: {
      title: 'Opening summary on bus fleet turnaround bottlenecks',
      stage: 'Stage 1: Critical Text Evaluation',
      latestTurnSpeaker: 'Chen',
      latestTurnText: 'Let us start with turnaround time.',
      latestTurnRevealedText: '',
      interruptedEarly: false,
    },
    status: 'submitting',
    createdAt: '2026-01-01T00:00:00.000Z',
    lastActiveAt: '2026-01-01T00:00:00.000Z',
    comprehensionTimeMs: 4_000,
    waitTimeMs: 1_800,
    speakingTimeMs: 42_000,
    inputMode: 'text',
    editedTranscript: 'A hybrid rollout by substation headroom.',
    sessionId: 'coach-session',
    followUpCount: 0,
    ...overrides,
  }
}

/** A review stream a test drives item by item. */
class ReviewFeed {
  private readonly queue: AttemptStreamEvent[] = []
  private waiting: (() => void) | undefined
  private ended = false
  /** Aborts observed from the view, proving whether it kept its subscription. */
  aborted = 0
  /** Streams the view currently holds open. */
  subscribers = 0

  push(event: AttemptStreamEvent): void {
    this.queue.push(event)
    this.wake()
  }

  async *iterate(signal: AbortSignal): AsyncIterable<AttemptStreamEvent> {
    this.subscribers += 1
    signal.addEventListener('abort', () => { this.aborted += 1 })
    try {
      while (!signal.aborted) {
        const next = this.queue.shift()
        if (next !== undefined) {
          yield next
          continue
        }
        if (this.ended) return
        await new Promise<void>((resolve) => {
          this.waiting = resolve
          signal.addEventListener('abort', () => { resolve() }, { once: true })
        })
      }
    } finally {
      this.subscribers -= 1
    }
  }

  private wake(): void {
    this.waiting?.()
    this.waiting = undefined
  }
}

/** Port backed by the real loader output of the repository fixture. */
interface FixturePort extends GdPracticePort {
  reloads: number
  submissions: Array<{ deckId: string; submission: DrillSubmissionInput; parentSessionId: string | undefined }>
  retries: string[]
  /** Session ids the view anchored deck reads to. */
  listSessionIds: string[]
  detailSessionIds: Array<[string, string, string | undefined]>
}

function fixturePort(
  catalog: DeckCatalog,
  details: Map<string, ScenarioDetail>,
  options: { feed?: ReviewFeed; attempt?: DrillAttempt; defaultWpm?: number } = {},
): FixturePort {
  const feed = options.feed ?? new ReviewFeed()
  const port: FixturePort = {
    reloads: 0,
    submissions: [],
    retries: [],
    listSessionIds: [],
    detailSessionIds: [],
    listDecks: (sessionId) => {
      port.listSessionIds.push(sessionId ?? '')
      return ok(catalog)
    },
    reloadDecks: () => {
      port.reloads += 1
      return ok(catalog)
    },
    getScenarioDetail: (deckId, scenarioId, sessionId) => {
      port.detailSessionIds.push([deckId, scenarioId, sessionId])
      return ok(details.get(`${deckId}/${scenarioId}`) ?? null)
    },
    getPreferences: () => ok({ speechProviderId: null, defaultWpm: options.defaultWpm ?? 150 }),
    submitDrillAttempt: (deckId, submission, parentSessionId) => {
      port.submissions.push({ deckId, submission, parentSessionId })
      return ok(options.attempt ?? attemptRecord({ scenarioId: submission.scenarioId }))
    },
    retryDrillAttempt: (attemptId) => {
      port.retries.push(attemptId)
      return ok(attemptRecord({ id: attemptId, status: 'submitting' }))
    },
    followAttemptStream: (attemptId, signal) => feed.iterate(signal),
    listAttempts: () => ok([]),
    deleteDrillAttempt: () => ok(false),
    followStore: () => (async function* empty() { /* no history stream in these cases */ })(),
    getAttemptDetail: (attemptId): Promise<RemoteResultLike<AttemptDetail | null>> => ok({
      attempt: options.attempt ?? attemptRecord({
        id: attemptId,
        status: 'completed',
        evaluation: { overallSummary: 'Solid.', dimensions: [], rawMarkdown: '## Overall\nSolid stance.' },
      }),
      followUps: [],
    }),
    sendFollowUp: (): AsyncIterable<FollowUpStreamEvent> =>
      (async function* empty() { /* no follow-up in this test */ })(),
    releaseAttemptHandle: () => ok(undefined),
    updateAttemptNote: (attemptId, note) => ok(attemptRecord({ id: attemptId, userNote: note })),
  }
  return port
}

let workspace: FixtureWorkspace
let catalog: DeckCatalog
let details: Map<string, ScenarioDetail>

beforeEach(async () => {
  workspace = await createFixtureWorkspace()
  const loaded = await loadDecks(workspace.root, createNodeDeckFs())
  catalog = loaded.catalog
  details = new Map()
  for (const [deckId, deck] of loaded.decks) {
    for (const [scenarioId, detail] of deck.scenarios) details.set(`${deckId}/${scenarioId}`, detail)
  }
})

afterEach(async () => {
  cleanup()
  await workspace.dispose()
})

/** Let the deck port promises and their effects settle. */
async function flush(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) await act(async () => { await Promise.resolve() })
}

/** Render the browsing view and wait for the first scenario to be loaded. */
async function renderBrowsing(options: {
  port?: FixturePort
  locale?: 'en' | 'zh'
  parentSessionId?: string
} = {}): Promise<FixturePort> {
  const port = options.port ?? fixturePort(catalog, details)
  render(
    <ScenarioDrillView
      t={translator(options.locale ?? 'en')}
      port={port}
      parentSessionId={options.parentSessionId}
    />,
  )
  await flush()
  return port
}

/** Finish comprehension, skip the reveal, answer, and submit. */
async function submitTurn(transcript = 'A hybrid rollout by substation headroom.'): Promise<void> {
  skipToWaiting()
  fireEvent.keyDown(screen.getByTestId('gd-drill'), { key: ' ' })
  fireEvent.change(screen.getByTestId('gd-response'), { target: { value: transcript } })
  fireEvent.keyDown(screen.getByTestId('gd-response'), { key: 'Enter' })
  await flush()
}

/** Finish comprehension and skip the reveal so the drill reaches `waiting`. */
function skipToWaiting(): void {
  fireEvent.click(screen.getByTestId('gd-primary'))
  fireEvent.click(screen.getByTestId('gd-skip-reveal'))
}

/** Advance fake time one act per millisecond, so effects can schedule the next timer. */
function advance(ms: number): void {
  for (let elapsed = 0; elapsed < ms; elapsed += 1) act(() => { vi.advanceTimersByTime(1) })
}

/** Coarse advance for long stretches where the timer refreshes every 100 ms. */
function advanceCoarse(ms: number): void {
  for (let elapsed = 0; elapsed < ms; elapsed += 100) act(() => { vi.advanceTimersByTime(100) })
}

/** The drilled scenario's phase, as the workspace advertises it. */
function phase(): string | null {
  return screen.getByTestId('gd-drill').getAttribute('data-phase')
}

/** The big monospace timer text. */
function timerText(): string {
  return screen.getByTestId('gd-timer').textContent ?? ''
}

/** The big monospace timer's colour band. */
function timerBand(): string | null {
  return screen.getByTestId('gd-timer').getAttribute('data-band')
}

describe('Scenario Drill view', () => {
  it('renders the workspace root and drill frame with real CSS-module class names', async () => {
    await renderBrowsing()

    const root = screen.getByTestId('gd-workspace')
    const drill = screen.getByTestId('gd-drill')
    // A record instead of a class-name string would render `[object Object]`
    // and silently drop every rule, which is a layout failure, not a style nit.
    expect(root.className).toContain('workspace')
    expect(root.className).not.toContain('[object')
    // The overlay marker is what the host uses to pin a full-height view.
    expect(root.hasAttribute('data-conversation-composer-overlay')).toBe(true)
    expect(root.firstElementChild?.className).toContain('topBar')
    expect(drill.className).toContain('workspace')
    expect(drill.querySelector('[class*="timerBar"]')).not.toBeNull()
    expect(drill.querySelector('[class*="dock"]')).not.toBeNull()
  })

  it('anchors every deck read to the calling Session workspace', async () => {
    const port = fixturePort(catalog, details)
    render(<ScenarioDrillView t={translator('en')} port={port} parentSessionId="outer-session" />)
    await flush()

    expect(port.listSessionIds).toEqual(['outer-session'])
    expect(port.detailSessionIds).toHaveLength(1)
    expect(port.detailSessionIds[0]?.[2]).toBe('outer-session')
  })

  it('opens on the fixture deck with the stage tree and the first scenario', async () => {
    await renderBrowsing()

    expect(screen.getByRole('heading', { name: 'Stage 1: Critical Text Evaluation' })).toBeDefined()
    expect(screen.getByRole('heading', { name: 'Stage 2: Applied Extension' })).toBeDefined()
    expect(screen.getByRole('button', { name: /Opening summary on bus fleet turnaround bottlenecks/ })).toBeDefined()
    expect(screen.getByRole('button', { name: /Challenging an overstated fast-charging efficiency claim/ })).toBeDefined()

    expect(screen.getByRole('combobox', { name: 'Scenario deck' })).toBeDefined()
    expect((screen.getByRole('combobox', { name: 'Scenario deck' }) as HTMLSelectElement).value).toBe('sample-deck')
    expect(screen.getByRole('button', { name: 'Reload decks' })).toBeDefined()

    const opening = screen.getByTestId('gd-detail')
    expect(opening.textContent).toContain('Stage 1 has just begun.')
    expect(opening.textContent).toContain('No prior turns.')
  })

  it('keeps Mock Discussion as a disabled placeholder beside the active mode', async () => {
    await renderBrowsing()

    const mock = screen.getByRole('button', { name: 'Mock Discussion' }) as HTMLButtonElement
    expect(mock.disabled).toBe(true)
    expect(screen.getByRole('button', { name: 'Scenario Drill' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByTestId('gd-detail')).toBeDefined()
  })

  it('renders a scenario Speaking Card with source tags, A4 badge, outline, and script', async () => {
    await renderBrowsing()

    fireEvent.click(screen.getByRole('button', {
      name: /Challenging an overstated fast-charging efficiency claim/,
    }))
    await flush()
    skipToWaiting()

    fireEvent.click(screen.getByRole('button', { name: /Speaking cards/ }))
    const cards = screen.getAllByTestId('gd-speaking-card')
    expect(cards).toHaveLength(2)

    const first = cards[0]
    expect(first?.textContent).toContain('challenge_politely')
    expect(first?.textContent).toContain('@ Peer dismisses swap outright -> [~] Narrow scope with peak-load data')
    expect(first?.textContent).toContain('[A]')
    expect(first?.textContent).toContain('[B]')
    expect(first?.textContent).toContain('[1]')
    expect(first?.textContent).toContain('Concede [B] fast-charging fit for strong-grid central hubs')
    expect(first?.querySelector('[data-testid="gd-a4-badge"]')).not.toBeNull()

    fireEvent.click(within(first as HTMLElement).getByRole('button', { name: 'Practice script' }))
    expect(first?.textContent).toContain('That is a fair point for central hubs where Report B shows strong grid capacity.')
    expect(first?.textContent).toContain('About 46s')

    expect(screen.getByTestId('gd-detail').textContent).toContain(
      'Suburban routes have longer layovers, so maybe charging speed matters less there.',
    )
  })

  it('reads the deck again from the Host when reload is pressed', async () => {
    const port = fixturePort(catalog, details)
    render(<ScenarioDrillView t={translator('en')} port={port} />)

    await flush()
    expect(port.reloads).toBe(0)

    fireEvent.click(screen.getByRole('button', { name: 'Reload decks' }))
    await waitFor(() => { expect(port.reloads).toBe(1) })
    expect(screen.getByTestId('gd-detail')).toBeDefined()
  })

  it('surfaces load warnings while keeping the valid cards browsable', async () => {
    const warned: DeckCatalog = {
      ...catalog,
      warnings: [{
        deckId: 'sample-deck',
        file: 'sample-deck/scenarios/sc-03-broken.yaml',
        scenarioId: 'sc-03-broken',
        code: 'yaml_parse',
        message: 'unexpected end of the stream within a flow collection',
      }],
    }
    render(<ScenarioDrillView t={translator('en')} port={fixturePort(warned, details)} />)

    expect((await screen.findByTestId('gd-warning-chip')).textContent).toBe('1 load warning(s)')
    expect(screen.getByTestId('gd-tree').textContent).toContain('sample-deck/scenarios/sc-03-broken.yaml')
    expect(screen.getByTestId('gd-tree').textContent).toContain('unexpected end of the stream')
    expect(screen.getByRole('button', { name: /Opening summary on bus fleet turnaround bottlenecks/ })).toBeDefined()
  })

  it('follows the active locale without remounting', async () => {
    const port = fixturePort(catalog, details)
    const { rerender } = render(<ScenarioDrillView t={translator('en')} port={port} />)
    await flush()
    expect(screen.getByRole('button', { name: 'Mock Discussion' })).toBeDefined()

    rerender(<ScenarioDrillView t={translator('zh')} port={port} />)

    expect(screen.getByRole('button', { name: '模拟讨论' })).toBeDefined()
    expect(screen.getByRole('button', { name: '重新读取' })).toBeDefined()
    expect(screen.getByText('情景背景')).toBeDefined()
    expect(screen.getByTestId('gd-detail').textContent).toContain('Stage 1 has just begun.')
  })

  it('names the decks root when it holds no deck', async () => {
    render(<ScenarioDrillView t={translator('en')} port={fixturePort({ ...catalog, decks: [], warnings: [] }, details)} />)

    expect(await screen.findByText(/No Scenario Deck found under .*local-prep/)).toBeDefined()
  })

  it('reports a failed deck listing instead of an endless loading state', async () => {
    const failing: GdPracticePort = {
      listDecks: () => Promise.resolve({ ok: false, error: { message: 'carrier stopped' } }),
      reloadDecks: () => Promise.resolve({ ok: false, error: { message: 'carrier stopped' } }),
      getScenarioDetail: () => Promise.resolve({ ok: true, value: null }),
      getPreferences: () => Promise.resolve({ ok: true, value: { speechProviderId: null, defaultWpm: 150 } }),
      submitDrillAttempt: () => Promise.resolve({ ok: false, error: { message: 'carrier stopped' } }),
      retryDrillAttempt: () => Promise.resolve({ ok: false, error: { message: 'carrier stopped' } }),
      followAttemptStream: () => (async function* empty() { /* no review while the carrier is down */ })(),
      listAttempts: () => Promise.resolve({ ok: false, error: { message: 'carrier stopped' } }),
      deleteDrillAttempt: () => Promise.resolve({ ok: false, error: { message: 'carrier stopped' } }),
      followStore: () => (async function* empty() { /* no stream while the carrier is down */ })(),
      getAttemptDetail: () => Promise.resolve({ ok: false, error: { message: 'carrier stopped' } }),
      sendFollowUp: () => (async function* empty() { /* no follow-up while the carrier is down */ })(),
      releaseAttemptHandle: () => Promise.resolve({ ok: true, value: undefined }),
      updateAttemptNote: () => Promise.resolve({ ok: false, error: { message: 'carrier stopped' } }),
    }
    render(<ScenarioDrillView t={translator('en')} port={failing} />)

    expect(await screen.findByText('Could not read Scenario Decks: carrier stopped')).toBeDefined()
  })

  it('explains that the Host namespace is unavailable in this window', () => {
    render(<ScenarioDrillView t={translator('en')} port={undefined} />)

    expect(screen.getByText('Scenario Drill data is unavailable in this window.')).toBeDefined()
    expect((screen.getByRole('button', { name: 'Reload decks' }) as HTMLButtonElement).disabled).toBe(true)
  })
})

describe('Scenario Drill keyboard loop', () => {
  beforeEach(() => {
    window.localStorage.clear()
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('hides the latest turn and the Speaking Cards until comprehension finishes', async () => {
    await renderBrowsing()

    expect(screen.queryByTestId('gd-latest-turn')).toBeNull()
    expect(screen.queryByTestId('gd-cards')).toBeNull()
    expect(screen.getByTestId('gd-primary').textContent).toContain('Finish comprehension')
    expect(phase()).toBe('comprehending')
    expect(document.activeElement).toBe(screen.getByTestId('gd-drill'))
  })

  it('streams the latest turn word by word at the persisted pace', async () => {
    await renderBrowsing()
    fireEvent.keyDown(screen.getByTestId('gd-drill'), { key: ' ' })

    const turn = (): string => screen.getByTestId('gd-latest-turn').textContent ?? ''
    expect(phase()).toBe('revealing')
    expect(turn()).toBe('')

    // First word at 120 ms, then one word per 60000/150 ms beat.
    advance(119)
    expect(turn()).toBe('')
    advance(1)
    expect(turn()).toBe('Let')
    advance(399)
    expect(turn()).toBe('Let')
    advance(1)
    expect(turn()).toBe('Let us')
  })

  it('ignores a jump-in inside the 300 ms debounce and freezes the word after it', async () => {
    await renderBrowsing()
    const drill = screen.getByTestId('gd-drill')

    fireEvent.keyDown(drill, { key: ' ' })
    advance(100)
    fireEvent.keyDown(drill, { key: ' ' })
    expect(phase()).toBe('revealing')
    expect(screen.getByTestId('gd-notice').textContent).toBe('Too early to jump in')

    advance(250)
    fireEvent.keyDown(drill, { key: ' ' })
    expect(phase()).toBe('speaking')
    expect(screen.getByTestId('gd-latest-turn').textContent).toBe('Let')
    expect(screen.getByTestId('gd-interrupted')).toBeDefined()
    expect(screen.getByTestId('gd-frozen-wait').textContent).toBe('Wait 0.0s')
    expect(timerText()).toBe('0.0s')
    expect(timerBand()).toBe('neutral')
  })

  it('runs the wait timer through its colour bands and freezes it when speaking starts', async () => {
    await renderBrowsing()
    skipToWaiting()

    expect(timerText()).toBe('0.0s')
    expect(timerBand()).toBe('green')
    // The dock buttons left the keyboard on the drill itself, not on a button
    // that a later phase unmounts.
    expect(document.activeElement).toBe(screen.getByTestId('gd-drill'))

    advanceCoarse(2_100)
    expect(timerText()).toBe('2.1s')
    expect(timerBand()).toBe('amber')

    advanceCoarse(2_000)
    expect(timerText()).toBe('4.1s')
    expect(timerBand()).toBe('red')

    fireEvent.keyDown(screen.getByTestId('gd-drill'), { key: ' ' })
    expect(phase()).toBe('speaking')
    expect(screen.getByTestId('gd-frozen-wait').textContent).toBe('Wait 4.1s')
    expect(timerText()).toBe('0.0s')
    expect(timerBand()).toBe('neutral')

    advanceCoarse(31_000)
    expect(timerText()).toBe('31.0s')
    expect(timerBand()).toBe('green')
    expect(screen.getByTestId('gd-frozen-wait').textContent).toBe('Wait 4.1s')

    advanceCoarse(30_000)
    expect(timerText()).toBe('61.0s')
    expect(timerBand()).toBe('amber')

    advanceCoarse(30_000)
    expect(timerText()).toBe('91.0s')
    expect(timerBand()).toBe('red')
  })

  it('auto-stops at 120 seconds and hands the turn to the Host', async () => {
    const port = await renderBrowsing()
    skipToWaiting()
    fireEvent.keyDown(screen.getByTestId('gd-drill'), { key: ' ' })
    fireEvent.change(screen.getByTestId('gd-response'), { target: { value: 'A hybrid rollout by substation headroom.' } })

    advanceCoarse(119_900)
    expect(port.submissions).toHaveLength(0)

    advanceCoarse(100)
    await flush()
    expect(port.submissions).toHaveLength(1)
    expect(port.submissions[0]?.submission).toMatchObject({
      scenarioId: 'sc-01-opening-summary',
      editedTranscript: 'A hybrid rollout by substation headroom.',
      speakingTimeMs: 120_000,
      interruptedEarly: false,
      inputMode: 'text',
    })
    expect(port.submissions[0]?.deckId).toBe('sample-deck')
    expect(phase()).toBe('evaluating')
    const primary = screen.getByTestId('gd-primary') as HTMLButtonElement
    expect(primary.disabled).toBe(true)
    expect(primary.textContent).toContain('Submitted')
  })

  it('focuses the response box, submits on Enter, and leaves Shift+Enter and Esc to the box', async () => {
    const port = await renderBrowsing()
    skipToWaiting()
    fireEvent.keyDown(screen.getByTestId('gd-drill'), { key: ' ' })

    const box = screen.getByTestId('gd-response') as HTMLTextAreaElement
    expect(document.activeElement).toBe(box)

    fireEvent.change(box, { target: { value: 'A hybrid rollout by substation headroom.' } })

    // Shift+Enter keeps the browser's own newline insert, so the shortcut must not consume it.
    expect(fireEvent.keyDown(box, { key: 'Enter', shiftKey: true })).toBe(true)
    await flush()
    expect(port.submissions).toHaveLength(0)

    // A foreground dialog owns Enter too, even inside the response box.
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    dialog.setAttribute('aria-modal', 'true')
    document.body.append(dialog)
    expect(fireEvent.keyDown(box, { key: 'Enter' })).toBe(true)
    await flush()
    expect(port.submissions).toHaveLength(0)
    dialog.remove()

    fireEvent.keyDown(box, { key: 'Escape' })
    expect(document.activeElement).toBe(screen.getByTestId('gd-drill'))

    box.focus()
    expect(fireEvent.keyDown(box, { key: 'Enter' })).toBe(false)
    await flush()
    expect(port.submissions).toHaveLength(1)
    expect(port.submissions[0]?.submission).toMatchObject({
      scenarioId: 'sc-01-opening-summary',
      editedTranscript: 'A hybrid rollout by substation headroom.',
    })
    expect(phase()).toBe('evaluating')
  })

  it('keeps an empty answer in speaking with a notice instead of submitting', async () => {
    const port = await renderBrowsing()
    skipToWaiting()
    fireEvent.keyDown(screen.getByTestId('gd-drill'), { key: ' ' })
    advanceCoarse(1_200)

    fireEvent.keyDown(screen.getByTestId('gd-response'), { key: 'Enter' })
    await flush()
    expect(port.submissions).toHaveLength(0)
    expect(phase()).toBe('speaking')
    expect(screen.getByTestId('gd-notice').textContent).toBe('Type a response first')
  })

  it('submits an early interruption with the frozen prefix and zero wait', async () => {
    const port = await renderBrowsing()
    const drill = screen.getByTestId('gd-drill')

    fireEvent.keyDown(drill, { key: ' ' })
    advance(350)
    fireEvent.keyDown(drill, { key: ' ' })
    expect(phase()).toBe('speaking')

    fireEvent.change(screen.getByTestId('gd-response'), { target: { value: 'Let me build on that.' } })
    fireEvent.keyDown(screen.getByTestId('gd-response'), { key: 'Enter' })
    await flush()

    expect(port.submissions[0]?.submission).toMatchObject({
      editedTranscript: 'Let me build on that.',
      waitTimeMs: 0,
      interruptedEarly: true,
      latestTurnRevealedText: 'Let',
    })
  })

  it('navigates the visible scenarios with the arrow keys but not mid-attempt', async () => {
    await renderBrowsing()
    const title = (): string | undefined => screen.getByRole('heading', { level: 2 }).textContent ?? undefined
    expect(title()).toBe('Opening summary on bus fleet turnaround bottlenecks')

    fireEvent.keyDown(screen.getByTestId('gd-drill'), { key: 'ArrowRight' })
    await flush()
    expect(title()).toBe('Challenging an overstated fast-charging efficiency claim')

    fireEvent.keyDown(screen.getByTestId('gd-drill'), { key: 'ArrowLeft' })
    await flush()
    expect(title()).toBe('Opening summary on bus fleet turnaround bottlenecks')

    skipToWaiting()
    fireEvent.keyDown(screen.getByTestId('gd-drill'), { key: ' ' })
    expect(phase()).toBe('speaking')
    expect((screen.getByRole('button', { name: /Next/ }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: /Previous/ }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.keyDown(screen.getByTestId('gd-drill'), { key: 'ArrowRight' })
    await flush()
    expect(title()).toBe('Opening summary on bus fleet turnaround bottlenecks')
  })

  it('guards every shortcut behind IME, modifiers, editable focus, modals, and key repeats', async () => {
    await renderBrowsing()
    const drill = screen.getByTestId('gd-drill')

    // IME composition, both the modern and the legacy signal.
    fireEvent.keyDown(drill, { key: ' ', isComposing: true })
    fireEvent.keyDown(drill, { key: 'Process', keyCode: 229 })
    expect(phase()).toBe('comprehending')

    // Modifier chords belong to the host.
    fireEvent.keyDown(drill, { key: ' ', ctrlKey: true })
    fireEvent.keyDown(drill, { key: ' ', metaKey: true })
    fireEvent.keyDown(drill, { key: 'ArrowRight', altKey: true })
    expect(phase()).toBe('comprehending')

    // A native control keeps its own keys.
    const deckSelect = screen.getByRole('combobox', { name: 'Scenario deck' })
    deckSelect.focus()
    fireEvent.keyDown(deckSelect, { key: ' ' })
    expect(phase()).toBe('comprehending')

    // A foreground modal owns the keyboard.
    drill.focus()
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    dialog.setAttribute('aria-modal', 'true')
    document.body.append(dialog)
    fireEvent.keyDown(drill, { key: ' ' })
    expect(phase()).toBe('comprehending')
    dialog.remove()

    // Held keys must not repeat an action.
    fireEvent.keyDown(drill, { key: ' ', repeat: true })
    expect(phase()).toBe('comprehending')

    // A real press does transition, and it consumes the default.
    expect(fireEvent.keyDown(drill, { key: ' ' })).toBe(false)
    expect(phase()).toBe('revealing')
  })

  it('follows new content, pauses on a manual scroll up, and resets to the top on a card switch', async () => {
    await renderBrowsing()
    const pane = screen.getByTestId('gd-scroll')
    Object.defineProperty(pane, 'scrollHeight', { configurable: true, value: 1_000 })
    Object.defineProperty(pane, 'clientHeight', { configurable: true, value: 300 })

    pane.scrollTop = 700
    fireEvent.scroll(pane)
    expect(screen.queryByRole('button', { name: /Back to bottom/ })).toBeNull()

    pane.scrollTop = 100
    fireEvent.scroll(pane)
    expect(screen.getByRole('button', { name: /Back to bottom/ })).toBeDefined()

    fireEvent.click(screen.getByRole('button', { name: /Back to bottom/ }))
    expect(pane.scrollTop).toBe(1_000)
    expect(screen.queryByRole('button', { name: /Back to bottom/ })).toBeNull()

    pane.scrollTop = 100
    fireEvent.scroll(pane)
    expect(screen.getByRole('button', { name: /Back to bottom/ })).toBeDefined()

    fireEvent.click(screen.getByRole('button', { name: /Challenging an overstated fast-charging efficiency claim/ }))
    await flush()
    const fresh = screen.getByTestId('gd-scroll')
    expect(fresh).not.toBe(pane)
    expect(fresh.scrollTop).toBe(0)
    expect(screen.queryByRole('button', { name: /Back to bottom/ })).toBeNull()
  })

  it('starts the Speaking Cards collapsed and discloses both levels without touching the clock', async () => {
    await renderBrowsing()
    fireEvent.click(screen.getByRole('button', { name: /Challenging an overstated fast-charging efficiency claim/ }))
    await flush()
    skipToWaiting()
    advanceCoarse(1_000)
    expect(timerText()).toBe('1.0s')

    expect(screen.queryByTestId('gd-speaking-card')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Speaking cards/ }))
    expect(screen.getAllByTestId('gd-speaking-card')).toHaveLength(2)

    const first = screen.getAllByTestId('gd-speaking-card')[0] as HTMLElement
    expect(first.textContent).toContain('challenge_politely')
    expect(first.textContent).toContain('A4')

    // Level 1: an external reference opens its spoken citation and A4 legend.
    fireEvent.click(within(first).getByRole('button', {
      name: 'Synthetic Municipal Fleet Reliability Benchmark 2024',
    }))
    const lookup = first.querySelector('[data-testid="gd-source-detail"]')
    expect(lookup?.textContent).toContain('the 2024 municipal fleet reliability benchmark')
    expect(lookup?.textContent).toContain('8 min swap vs 42 min fast-charge turnaround')

    // Level 2: the practice script, still without pausing the response clock.
    fireEvent.click(within(first).getByRole('button', { name: 'Practice script' }))
    expect(first.textContent).toContain('That is a fair point for central hubs')
    expect(first.textContent).toContain('About 46s')

    advanceCoarse(1_000)
    expect(timerText()).toBe('2.0s')
    expect(phase()).toBe('waiting')
  })

  it('keeps one primary button in one dock slot across every phase and card expansion', async () => {
    await renderBrowsing()
    const drill = screen.getByTestId('gd-drill')
    const primary = screen.getByTestId('gd-primary')
    const dock = screen.getByTestId('gd-dock')
    const center = primary.parentElement

    const assertAnchored = (): void => {
      expect(screen.getByTestId('gd-primary')).toBe(primary)
      expect(primary.parentElement).toBe(center)
      expect(center?.parentElement).toBe(dock)
    }

    assertAnchored()
    fireEvent.keyDown(drill, { key: ' ' })
    advance(120)
    assertAnchored()
    fireEvent.click(screen.getByTestId('gd-skip-reveal'))
    assertAnchored()
    fireEvent.click(screen.getByRole('button', { name: /Speaking cards/ }))
    assertAnchored()
    fireEvent.keyDown(screen.getByTestId('gd-drill'), { key: ' ' })
    expect(phase()).toBe('speaking')
    assertAnchored()
  })

  it('persists the chosen pace and reveals the next scenario at it', async () => {
    const first = render(
      <ScenarioDrillView t={translator('en')} port={fixturePort(catalog, details)} />,
    )
    await flush()

    const pace = screen.getByRole('combobox', { name: 'Pace' }) as HTMLSelectElement
    expect(pace.value).toBe('150')
    fireEvent.change(pace, { target: { value: '180' } })
    expect(window.localStorage.getItem('gd-practitioner.wpm')).toBe('180')
    first.unmount()

    await renderBrowsing()
    expect((screen.getByRole('combobox', { name: 'Pace' }) as HTMLSelectElement).value).toBe('180')

    fireEvent.keyDown(screen.getByTestId('gd-drill'), { key: ' ' })
    advance(120)
    expect(screen.getByTestId('gd-latest-turn').textContent).toBe('Let')
    advance(332)
    expect(screen.getByTestId('gd-latest-turn').textContent).toBe('Let')
    advance(1)
    expect(screen.getByTestId('gd-latest-turn').textContent).toBe('Let us')
  })

  it('starts at the Host default pace when this browser holds no value', async () => {
    await renderBrowsing({ port: fixturePort(catalog, details, { defaultWpm: 180 }) })

    // No stored pace: the plugin row's configured value is the starting pace.
    expect((screen.getByRole('combobox', { name: 'Pace' }) as HTMLSelectElement).value).toBe('180')
  })

  it('keeps the pace this browser persisted over the Host default', async () => {
    window.localStorage.setItem('gd-practitioner.wpm', '120')
    await renderBrowsing({ port: fixturePort(catalog, details, { defaultWpm: 180 }) })

    expect((screen.getByRole('combobox', { name: 'Pace' }) as HTMLSelectElement).value).toBe('120')
  })

  it('keeps the second unit in the locale in both dictionaries', async () => {
    await renderBrowsing({ locale: 'zh' })
    skipToWaiting()

    expect(screen.getByTestId('gd-timer').textContent).toBe('0.0s')
    fireEvent.keyDown(screen.getByTestId('gd-drill'), { key: ' ' })
    expect(screen.getByTestId('gd-frozen-wait').textContent).toBe('等待 0.0s')
  })
})

describe('Coach review', () => {
  beforeEach(() => {
    window.localStorage.clear()
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('streams the coach review into the panel and settles on the stored verdict', async () => {
    const feed = new ReviewFeed()
    const port = await renderBrowsing({
      port: fixturePort(catalog, details, { feed }),
      parentSessionId: 'outer-session',
    })
    await submitTurn()

    expect(port.submissions).toHaveLength(1)
    expect(port.submissions[0]?.parentSessionId).toBe('outer-session')
    expect(port.submissions[0]?.deckId).toBe('sample-deck')
    expect(screen.getByTestId('gd-review').textContent).toContain('Coach is reviewing…')

    feed.push({ kind: 'review', markdown: '## Overall\nSolid stance.', status: 'submitting' })
    await flush()
    expect(screen.getByTestId('gd-review-text').textContent).toBe('## Overall\nSolid stance.')
    expect(phase()).toBe('evaluating')

    feed.push({
      kind: 'settled',
      attempt: attemptRecord({
        status: 'completed',
        evaluation: { overallSummary: 'Solid.', dimensions: [], rawMarkdown: '## Overall\nSolid stance.' },
      }),
    })
    await flush()
    expect(phase()).toBe('follow_up_ready')
    // The settled verdict moves into the follow-up panel, read back from storage.
    expect(screen.getByTestId('gd-follow-up-verdict').textContent).toBe('## Overall\nSolid stance.')
  })

  it('freezes a failed review with its timings and retries it from the same dock button', async () => {
    const feed = new ReviewFeed()
    const port = await renderBrowsing({ port: fixturePort(catalog, details, { feed }) })
    skipToWaiting()
    fireEvent.keyDown(screen.getByTestId('gd-drill'), { key: ' ' })
    advanceCoarse(12_000)
    fireEvent.change(screen.getByTestId('gd-response'), { target: { value: 'A hybrid rollout.' } })
    fireEvent.keyDown(screen.getByTestId('gd-response'), { key: 'Enter' })
    await flush()

    feed.push({
      kind: 'settled',
      attempt: attemptRecord({ status: 'failed', failureReason: 'provider unavailable' }),
    })
    await flush()

    expect(phase()).toBe('failed')
    expect(screen.getByTestId('gd-review-failed').textContent).toContain('provider unavailable')
    expect(screen.getByTestId('gd-review-failed').textContent).toContain('Your transcript and timings are saved.')
    // The timings the attempt was answered with stay frozen on screen.
    expect(timerText()).toBe('12.0s')
    expect(timerBand()).toBe('muted')
    const primary = screen.getByTestId('gd-primary') as HTMLButtonElement
    expect(primary.textContent).toContain('Retry review')

    fireEvent.keyDown(screen.getByTestId('gd-drill'), { key: ' ' })
    await flush()
    expect(port.retries).toEqual(['attempt-1'])
    expect(phase()).toBe('evaluating')

    feed.push({ kind: 'review', markdown: '## Overall\nRecovered.', status: 'submitting' })
    await flush()
    expect(screen.getByTestId('gd-review-text').textContent).toBe('## Overall\nRecovered.')
  })

  it('retries a submission the Host never stored by sending the kept answer again', async () => {
    const feed = new ReviewFeed()
    const port = fixturePort(catalog, details, { feed })
    let accepted = 0
    port.submitDrillAttempt = (deckId, submission, parentSessionId) => {
      port.submissions.push({ deckId, submission, parentSessionId })
      accepted += 1
      return accepted === 1
        ? Promise.resolve({ ok: false, error: { message: 'carrier stopped' } })
        : Promise.resolve({ ok: true, value: attemptRecord({ id: 'attempt-2' }) })
    }
    await renderBrowsing({ port })
    await submitTurn()

    expect(phase()).toBe('failed')
    expect(screen.getByTestId('gd-review-failed').textContent).toContain('carrier stopped')

    fireEvent.keyDown(screen.getByTestId('gd-drill'), { key: ' ' })
    await flush()
    // Nothing was stored, so retry resends the answered turn instead of a no-op.
    expect(port.submissions).toHaveLength(2)
    expect(port.submissions[1]?.submission).toMatchObject({
      editedTranscript: 'A hybrid rollout by substation headroom.',
    })
    expect(phase()).toBe('evaluating')
  })

  it('keeps evaluating when the reader moves to another card mid-stream', async () => {
    const feed = new ReviewFeed()
    await renderBrowsing({ port: fixturePort(catalog, details, { feed }) })
    await submitTurn()
    feed.push({ kind: 'review', markdown: '## Overall\nStill writing', status: 'submitting' })
    await flush()
    expect(feed.subscribers).toBe(1)

    fireEvent.keyDown(screen.getByTestId('gd-drill'), { key: 'ArrowRight' })
    await flush()
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe(
      'Challenging an overstated fast-charging efficiency claim',
    )
    // Leaving the card drops the panel, never the Host's evaluation.
    expect(feed.aborted).toBe(0)
    expect(feed.subscribers).toBe(1)

    feed.push({
      kind: 'settled',
      attempt: attemptRecord({ status: 'completed', evaluation: { overallSummary: 'Full', dimensions: [], rawMarkdown: '## Overall\nDone.' } }),
    })
    await flush()
    expect(feed.aborted).toBe(0)
  })
})
