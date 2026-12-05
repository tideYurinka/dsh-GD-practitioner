// @vitest-environment jsdom
/**
 * Client seam for historical attempt playback: a stored attempt row in the
 * scenario tree opens its frozen record and prior follow-up conversation in the
 * right pane, an archived scenario replays through the very same entry, and the
 * Coach is only woken when the reader actually sends a question.
 *
 * Only the Host port is a fake: the deck, its cards, and the stored attempts are
 * authored here, and every assertion goes through the rendered
 * `<ScenarioDrillView />`.
 */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ScenarioDrillView } from '../src/client/ScenarioDrillView.js'
import type { DrillTranslate, GdPracticePort, RemoteResultLike } from '../src/client/remote-port.js'
import { summarizeAttempt } from '../src/host/attempt-sync.js'
import type {
  AttemptDetail,
  AttemptStreamEvent,
  DeckCatalog,
  DeckSummary,
  DrillAttempt,
  DrillAttemptSummary,
  DrillSubmissionInput,
  FollowUpMessage,
  FollowUpStreamEvent,
  ScenarioDetail,
} from '../src/shared/contract.js'
import en from '../locale/en.json'
import zh from '../locale/zh.json'

const DECK = 'playback-deck'

/** Translate through the real dictionaries so a missing key fails the assertion. */
function translator(locale: 'en' | 'zh' = 'en'): DrillTranslate {
  const dictionary: Record<string, string> = locale === 'en' ? en.messages : zh.messages
  return (key, params) => {
    const template = dictionary[key] ?? key
    return template.replace(/\{(\w+)\}/gu, (match, name: string) => String(params?.[name] ?? match))
  }
}

const ok = <T,>(value: T): Promise<RemoteResultLike<T>> => Promise.resolve({ ok: true, value })

/** The live card this test drills, plus the card that left the deck. */
function buildDeck(): { catalog: DeckCatalog; details: Map<string, ScenarioDetail> } {
  const scenarios = [
    { id: 'a', order: 1, title: 'Scenario A', stage: 'stage1', likelihood: 5 },
    { id: 'b', order: 2, title: 'Scenario B', stage: 'stage1', likelihood: 4 },
  ]
  const deck: DeckSummary = {
    id: DECK,
    title: 'Playback Deck',
    cardLanguage: 'en',
    strictExamLanguage: true,
    stages: [{ id: 'stage1', label: 'Stage stage1', description: '' }],
    scenarios,
    rubric: { maxTotalScore: 15 },
  }
  const details = new Map<string, ScenarioDetail>()
  for (const scenario of scenarios) {
    details.set(`${DECK}/${scenario.id}`, {
      deckId: DECK,
      id: scenario.id,
      order: scenario.order,
      title: scenario.title,
      stage: scenario.stage,
      sourcePerspective: 'core',
      likelihood: scenario.likelihood,
      background: `${scenario.title} background.`,
      priorTurns: [],
      latestTurn: { speaker: 'Chen', text: 'Let us compare the two routes.' },
      speakingCards: [],
    })
  }
  return { catalog: { decksRoot: '/local-prep', decks: [deck], warnings: [] }, details }
}

/** One stored attempt, as the fake Host keeps it. */
function attemptOf(overrides: Partial<DrillAttempt> = {}): DrillAttempt {
  return {
    id: 'a-old',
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
    comprehensionTimeMs: 4_000,
    waitTimeMs: 1_800,
    speakingTimeMs: 42_000,
    inputMode: 'text',
    editedTranscript: 'A hybrid rollout by substation headroom.',
    sessionId: 'coach-session',
    followUpCount: 1,
    userNote: 'Remember the swap phase.',
    evaluation: {
      overallSummary: 'Solid.',
      dimensions: [{ key: 'clarity', label: 'Clarity', score: 12, comment: 'Clear' }],
      rawMarkdown: '## Overall\nSolid stance.',
    },
    ...overrides,
  }
}

/** Follow-up stream a test drives chunk by chunk. */
class FollowFeed {
  private readonly queue: FollowUpStreamEvent[] = []
  private waiting: (() => void) | undefined
  readonly questions: string[] = []

  push(event: FollowUpStreamEvent): void {
    this.queue.push(event)
    this.waiting?.()
    this.waiting = undefined
  }

  async *iterate(question: string, signal: AbortSignal): AsyncIterable<FollowUpStreamEvent> {
    this.questions.push(question)
    while (!signal.aborted) {
      const next = this.queue.shift()
      if (next !== undefined) {
        yield next
        continue
      }
      await new Promise<void>((resolve) => {
        this.waiting = resolve
        signal.addEventListener('abort', () => { resolve() }, { once: true })
      })
    }
  }
}

/** In-memory Host that records every call the playback makes. */
class SharedHost {
  readonly details = buildDeck()
  readonly feed = new FollowFeed()
  /** Attempt ids whose cold read the view asked for. */
  readonly reads: string[] = []
  /** Attempt ids the view released on leaving. */
  readonly releases: string[] = []
  readonly notes: Array<{ attemptId: string; note: string }> = []
  readonly created: string[] = []
  readonly submissions: Array<{ deckId: string; submission: DrillSubmissionInput }> = []
  readonly port: GdPracticePort
  private readonly attempts: DrillAttempt[]
  private readonly followUps: FollowUpMessage[] = [
    { role: 'user', text: 'How do I open more crisply?' },
    { role: 'assistant', text: 'Lead with the number, then the proposal.' },
  ]

  constructor() {
    this.attempts = [
      attemptOf(),
      attemptOf({
        id: 'gone-1',
        scenarioId: 'gone',
        scenarioSnapshot: {
          title: 'Retired scenario',
          stage: 'Stage stage1',
          latestTurnSpeaker: 'Chen',
          latestTurnText: 'A retired turn.',
          latestTurnRevealedText: '',
          interruptedEarly: false,
        },
        evaluation: {
          overallSummary: 'Old.',
          dimensions: [],
          rawMarkdown: '## Overall\nRetired verdict.',
        },
        userNote: undefined,
      }),
    ]
    this.port = {
      listDecks: () => ok(this.details.catalog),
      reloadDecks: () => ok(this.details.catalog),
      getScenarioDetail: (deckId, scenarioId) => ok(this.details.details.get(`${deckId}/${scenarioId}`) ?? null),
      getPreferences: () => ok({ speechProviderId: null, defaultWpm: 150 }),
      submitDrillAttempt: (deckId, submission) => {
        this.submissions.push({ deckId, submission })
        const created = attemptOf({
          id: 'a-new',
          scenarioId: submission.scenarioId,
          status: 'submitting',
          editedTranscript: submission.editedTranscript,
          evaluation: undefined,
          userNote: undefined,
        })
        this.created.push(created.id)
        return ok(created)
      },
      retryDrillAttempt: () => Promise.reject(new Error('this test never retries')),
      followAttemptStream: (): AsyncIterable<AttemptStreamEvent> =>
        (async function* empty() { /* the new attempt keeps a submitting review */ })(),
      listAttempts: (deckId, limit) => ok(this.snapshot(deckId).slice(0, limit ?? 20)),
      deleteDrillAttempt: () => Promise.reject(new Error('this test never deletes')),
      followStore: (): AsyncIterable<never> =>
        (async function* empty() { /* the listing above is this test's whole window */ })(),
      getAttemptDetail: (attemptId): Promise<RemoteResultLike<AttemptDetail | null>> => {
        this.reads.push(attemptId)
        const attempt = this.attempts.find(candidate => candidate.id === attemptId)
        return ok(attempt === undefined ? null : { attempt, followUps: this.followUps })
      },
      sendFollowUp: (attemptId, question, signal) => this.feed.iterate(question, signal),
      releaseAttemptHandle: (attemptId) => {
        this.releases.push(attemptId)
        return ok(undefined)
      },
      updateAttemptNote: (attemptId, note) => {
        this.notes.push({ attemptId, note })
        return ok(attemptOf({ id: attemptId, userNote: note }))
      },
    }
  }

  /** The attempt summaries this deck's listing carries. */
  private snapshot(deckId: string): DrillAttemptSummary[] {
    return this.attempts
      .filter(attempt => attempt.deckId === deckId)
      .map(summarizeAttempt)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
  }
}

beforeEach(() => {
  window.localStorage.clear()
  vi.useFakeTimers()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

/** Let every port promise and its effects settle. */
async function flush(): Promise<void> {
  for (let turn = 0; turn < 6; turn += 1) await act(async () => { await Promise.resolve() })
}

/** Render the whole view over the fake Host and wait for the first card. */
async function renderView(host: SharedHost, locale: 'en' | 'zh' = 'en') {
  const view = render(<ScenarioDrillView t={translator(locale)} port={host.port} parentSessionId="outer-session" />)
  await flush()
  return view
}

/** The drilled scenario's phase, as the workspace advertises it. */
function phase(): string | null {
  return screen.getByTestId('gd-drill').getAttribute('data-phase')
}

/** Open one Level 2 attempt row. */
function openAttempt(scope: HTMLElement, attemptId: string): void {
  const row = scope.querySelector<HTMLElement>(`[data-testid="gd-attempt-row"][data-attempt-id="${attemptId}"]`)
  if (row === null) throw new Error(`no attempt row ${attemptId}`)
  fireEvent.click(within(row).getByTestId('gd-attempt-open'))
}

/** Finish comprehension and skip the reveal so the drill reaches `waiting`. */
function skipToWaiting(): void {
  fireEvent.click(screen.getByTestId('gd-primary'))
  fireEvent.click(screen.getByTestId('gd-skip-reveal'))
}

/** Answer the turn in keyboard mode and submit it. */
async function submitTurnKeyboard(text = 'A fresh answer.'): Promise<void> {
  skipToWaiting()
  fireEvent.keyDown(screen.getByTestId('gd-drill'), { key: ' ' })
  fireEvent.change(screen.getByTestId('gd-response'), { target: { value: text } })
  fireEvent.keyDown(screen.getByTestId('gd-response'), { key: 'Enter' })
  await flush()
}

describe('Historical attempt playback', () => {
  it('replays a stored attempt without waking the Coach', async () => {
    const host = new SharedHost()
    const view = await renderView(host)
    const tree = within(view.container).getByTestId('gd-tree')

    openAttempt(tree, 'a-old')
    await flush()

    // Opening an attempt is one cold read, never a follow-up.
    expect(host.reads).toEqual(['a-old'])
    expect(host.feed.questions).toEqual([])
    const playback = within(view.container).getByTestId('gd-attempt-playback')
    expect(playback.getAttribute('data-attempt-id')).toBe('a-old')
    // The frozen timings, the kept answer, the verdict, and the prior
    // conversation all come from the stored record.
    expect(within(playback).getByTestId('gd-follow-up-timings').textContent).toBe('Wait 1.8s · Spoke 42.0s')
    expect(within(playback).getByTestId('gd-follow-up-answer').textContent)
      .toBe('What you said: A hybrid rollout by substation headroom.')
    expect(within(playback).getByTestId('gd-follow-up-verdict').textContent).toBe('## Overall\nSolid stance.')
    const log = within(playback).getByTestId('gd-follow-up-log')
    expect(log.textContent).toContain('How do I open more crisply?')
    expect(log.textContent).toContain('Lead with the number, then the proposal.')
    expect((within(playback).getByTestId('gd-follow-up-note') as HTMLTextAreaElement).value)
      .toBe('Remember the swap phase.')

    // Selecting another card leaves the frozen pane for a live drill.
    fireEvent.click(within(tree).getByRole('button', { name: /Scenario B/ }))
    await flush()
    expect(within(view.container).queryByTestId('gd-attempt-playback')).toBeNull()
    expect(within(view.container).getByTestId('gd-detail').textContent).toContain('Scenario B background.')
  })

  it('replays an archived scenario through the same entry point', async () => {
    const host = new SharedHost()
    const view = await renderView(host)
    const tree = within(view.container).getByTestId('gd-tree')

    fireEvent.click(within(tree).getByRole('button', { name: 'Archived Scenarios' }))
    const archivedRow = within(tree).getByTestId('gd-archived-row')
    const archivedItem = archivedRow.closest('li')
    if (archivedItem === null) throw new Error('the archived row lost its item')
    fireEvent.click(within(archivedItem).getByRole('button', { name: 'Drill attempts' }))
    openAttempt(tree, 'gone-1')
    await flush()

    expect(host.reads).toEqual(['gone-1'])
    expect(host.feed.questions).toEqual([])
    const playback = within(view.container).getByTestId('gd-attempt-playback')
    expect(playback.textContent).toContain('Retired scenario')
    expect(playback.textContent).toContain('left the deck')
    expect(within(playback).getByTestId('gd-follow-up-verdict').textContent).toContain('Retired verdict.')
    // An archived attempt has no card to re-drill, so it offers no such action.
    expect(within(playback).queryByTestId('gd-redrill')).toBeNull()
  })

  it('sends a follow-up from playback, and only then wakes the Coach', async () => {
    const host = new SharedHost()
    const view = await renderView(host)
    const tree = within(view.container).getByTestId('gd-tree')
    openAttempt(tree, 'a-old')
    await flush()

    fireEvent.click(screen.getByTestId('gd-follow-up-ask'))
    const draft = screen.getByTestId('gd-follow-up-draft') as HTMLTextAreaElement
    fireEvent.change(draft, { target: { value: 'What should I improve?' } })
    expect(host.feed.questions).toEqual([])
    fireEvent.keyDown(draft, { key: 'Enter' })
    await flush()

    expect(host.feed.questions).toEqual(['What should I improve?'])
    expect(screen.getByTestId('gd-follow-up').getAttribute('data-phase')).toBe('follow_up_streaming')
    host.feed.push({ kind: 'delta', text: 'Lead with the number.' })
    await flush()
    expect(screen.getByTestId('gd-follow-up-reply').textContent).toBe('Lead with the number.')

    host.feed.push({
      kind: 'settled',
      attempt: attemptOf({ followUpCount: 2 }),
    })
    await flush()
    expect(screen.getByTestId('gd-follow-up').getAttribute('data-phase')).toBe('follow_up_ready')
    expect(within(view.container).getByTestId('gd-follow-up-log').textContent)
      .toContain('Lead with the number.')
  })

  it('re-drills a live historical attempt into a brand-new attempt', async () => {
    const host = new SharedHost()
    const view = await renderView(host)
    const tree = within(view.container).getByTestId('gd-tree')
    openAttempt(tree, 'a-old')
    await flush()

    fireEvent.click(screen.getByTestId('gd-redrill'))
    await flush()

    // The playback is gone and the same scenario starts from comprehension.
    expect(within(view.container).queryByTestId('gd-attempt-playback')).toBeNull()
    expect(phase()).toBe('comprehending')
    const title = screen.getByRole('heading', { level: 2 }).textContent
    expect(title).toBe('Scenario A')

    await submitTurnKeyboard()
    expect(host.submissions).toHaveLength(1)
    expect(host.submissions[0]?.submission.scenarioId).toBe('a')
    // The Host appended a fresh attempt instead of rewriting the replayed one.
    expect(host.created).toEqual(['a-new'])
  })
})
