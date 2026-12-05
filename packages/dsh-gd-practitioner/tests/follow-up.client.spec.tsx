// @vitest-environment jsdom
/**
 * Client seam for the post-review follow-up loop: cold playback of a completed
 * attempt, the four follow-up phases, Space short/long press semantics, the
 * personal note, and re-drilling as a brand-new attempt.
 *
 * The view is rendered whole; only its outer ports (`gdPractice`, speech, audio)
 * are fakes.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ScenarioDrillView } from '../src/client/ScenarioDrillView.js'
import type { DrillTranslate, GdPracticePort, RemoteResultLike } from '../src/client/remote-port.js'
import type { SpeechPort } from '../src/client/speech/speech-port.js'
import type { VoiceAudioPort } from '../src/client/voice/capture.js'
import { loadDecks } from '../src/host/deck-loader.js'
import type {
  AttemptDetail,
  AttemptStreamEvent,
  DeckCatalog,
  DrillAttempt,
  DrillSubmissionInput,
  FollowUpMessage,
  FollowUpStreamEvent,
  ScenarioDetail,
} from '../src/shared/contract.js'
import en from '../locale/en.json'
import zh from '../locale/zh.json'
import { createFixtureWorkspace, createNodeDeckFs, type FixtureWorkspace } from './support/fixture-decks.js'
import { createFakeAudio, createFakeSpeech, type FakeAudio, type FakeSpeech } from './support/voice-ports.js'

/** Translate through the real dictionaries so a missing key fails the assertion. */
function translator(locale: 'en' | 'zh'): DrillTranslate {
  const dictionary: Record<string, string> = locale === 'en' ? en.messages : zh.messages
  return (key, params) => {
    const template = dictionary[key] ?? key
    return template.replace(/\{(\w+)\}/gu, (match, name: string) => String(params?.[name] ?? match))
  }
}

const ok = <T,>(value: T): Promise<RemoteResultLike<T>> => Promise.resolve({ ok: true, value })

/** One stored attempt as the fake Host hands it back. */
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
    status: 'completed',
    createdAt: '2026-01-01T00:00:00.000Z',
    lastActiveAt: '2026-01-01T00:00:00.000Z',
    comprehensionTimeMs: 4_000,
    waitTimeMs: 1_800,
    speakingTimeMs: 42_000,
    inputMode: 'text',
    editedTranscript: 'A hybrid rollout by substation headroom.',
    sessionId: 'coach-session',
    followUpCount: 0,
    evaluation: {
      overallSummary: 'Solid.',
      dimensions: [],
      rawMarkdown: '## Overall\nSolid stance on substation headroom.',
    },
    ...overrides,
  }
}

/** Review stream a test drives item by item. */
class ReviewFeed {
  private readonly queue: AttemptStreamEvent[] = []
  private waiting: (() => void) | undefined
  private ended = false

  push(event: AttemptStreamEvent): void {
    this.queue.push(event)
    this.waiting?.()
    this.waiting = undefined
  }

  async *iterate(signal: AbortSignal): AsyncIterable<AttemptStreamEvent> {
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
  }
}

/** Follow-up stream a test drives chunk by chunk. */
class FollowFeed {
  private readonly queue: FollowUpStreamEvent[] = []
  private waiting: (() => void) | undefined
  readonly questions: string[] = []
  aborted = 0
  subscribers = 0

  push(event: FollowUpStreamEvent): void {
    this.queue.push(event)
    this.waiting?.()
    this.waiting = undefined
  }

  async *iterate(question: string, signal: AbortSignal): AsyncIterable<FollowUpStreamEvent> {
    this.questions.push(question)
    this.subscribers += 1
    signal.addEventListener('abort', () => { this.aborted += 1 })
    try {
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
    } finally {
      this.subscribers -= 1
    }
  }
}

/** Port recording every follow-up interaction the view makes. */
interface FollowPort extends GdPracticePort {
  submissions: Array<{ deckId: string; submission: DrillSubmissionInput; parentSessionId: string | undefined }>
  /** Attempt ids the cold read was asked for. */
  details: string[]
  notes: Array<{ attemptId: string; note: string }>
  releases: string[]
  /** Stored attempts by id, including the completed review each one owns. */
  attempts: Map<string, DrillAttempt>
  created: string[]
  /** Prior conversation served on every cold read. */
  followUps: FollowUpMessage[]
}

function fixturePort(
  catalog: DeckCatalog,
  details: Map<string, ScenarioDetail>,
  options: { review?: ReviewFeed; follow?: FollowFeed } = {},
): FollowPort {
  const review = options.review ?? new ReviewFeed()
  const follow = options.follow ?? new FollowFeed()
  let counter = 0
  const port: FollowPort = {
    submissions: [],
    details: [],
    notes: [],
    releases: [],
    attempts: new Map(),
    created: [],
    followUps: [],
    listDecks: () => ok(catalog),
    reloadDecks: () => ok(catalog),
    getScenarioDetail: (deckId, scenarioId) => ok(details.get(`${deckId}/${scenarioId}`) ?? null),
    getPreferences: () => ok({ speechProviderId: null, defaultWpm: 150 }),
    submitDrillAttempt: (deckId, submission, parentSessionId) => {
      port.submissions.push({ deckId, submission, parentSessionId })
      counter += 1
      const attempt = attemptRecord({ id: `attempt-${String(counter)}`, status: 'submitting', ...submission })
      port.attempts.set(attempt.id, attempt)
      port.created.push(attempt.id)
      return ok(attempt)
    },
    retryDrillAttempt: () => Promise.reject(new Error('this test never retries')),
    followAttemptStream: (attemptId, signal) => review.iterate(signal),
    listAttempts: () => ok([]),
    deleteDrillAttempt: () => Promise.reject(new Error('this test never deletes')),
    followStore: () => (async function* empty() { /* no history stream in the follow-up tests */ })(),
    getAttemptDetail: (attemptId): Promise<RemoteResultLike<AttemptDetail | null>> => {
      port.details.push(attemptId)
      const attempt = port.attempts.get(attemptId)
      return ok(attempt === undefined ? null : { attempt, followUps: port.followUps })
    },
    sendFollowUp: (attemptId, question, signal): AsyncIterable<FollowUpStreamEvent> =>
      follow.iterate(question, signal),
    releaseAttemptHandle: (attemptId) => {
      port.releases.push(attemptId)
      return ok(undefined)
    },
    updateAttemptNote: (attemptId, note) => {
      port.notes.push({ attemptId, note })
      const attempt = port.attempts.get(attemptId) ?? attemptRecord({ id: attemptId })
      const updated = { ...attempt, userNote: note.trim() === '' ? undefined : note.trim() }
      port.attempts.set(attemptId, updated)
      return ok(updated)
    },
  }
  return port
}

let workspace: FixtureWorkspace
let catalog: DeckCatalog
let details: Map<string, ScenarioDetail>

beforeEach(async () => {
  window.localStorage.clear()
  vi.useFakeTimers()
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
  vi.useRealTimers()
  await workspace.dispose()
})

/** Let the port promises and their effects settle. */
async function flush(): Promise<void> {
  for (let turn = 0; turn < 6; turn += 1) await act(async () => { await Promise.resolve() })
}

/** Advance fake time one act per step, so effects can schedule the next timer. */
function advance(ms: number): void {
  for (let elapsed = 0; elapsed < ms; elapsed += 100) act(() => { vi.advanceTimersByTime(100) })
}

interface RenderOptions {
  port?: FollowPort
  speech?: SpeechPort
  audio?: VoiceAudioPort
  locale?: 'en' | 'zh'
}

/** Render the whole view over the fixture deck and wait for the first card. */
async function renderView(options: RenderOptions = {}): Promise<FollowPort> {
  const port = options.port ?? fixturePort(catalog, details)
  render(
    <ScenarioDrillView
      t={translator(options.locale ?? 'en')}
      port={port}
      speech={options.speech}
      audio={options.audio}
      parentSessionId="outer-session"
    />,
  )
  await flush()
  return port
}

/** The drilled scenario's phase, as the workspace advertises it. */
function phase(): string | null {
  return screen.getByTestId('gd-drill').getAttribute('data-phase')
}

/** Finish comprehension and skip the reveal so the drill reaches `waiting`. */
function skipToWaiting(): void {
  fireEvent.click(screen.getByTestId('gd-primary'))
  fireEvent.click(screen.getByTestId('gd-skip-reveal'))
}

/** Answer the turn in keyboard mode and submit it. */
async function submitTurnKeyboard(text = 'A hybrid rollout by substation headroom.'): Promise<void> {
  skipToWaiting()
  fireEvent.keyDown(screen.getByTestId('gd-drill'), { key: ' ' })
  fireEvent.change(screen.getByTestId('gd-response'), { target: { value: text } })
  fireEvent.keyDown(screen.getByTestId('gd-response'), { key: 'Enter' })
  await flush()
}

/** Answer the turn by holding Space, then submit the recognized transcript. */
async function submitTurnVoice(speech: FakeSpeech, text = 'A hybrid rollout by substation headroom.'): Promise<void> {
  skipToWaiting()
  const drill = screen.getByTestId('gd-drill')
  fireEvent.keyDown(drill, { key: ' ' })
  advance(2_000)
  fireEvent.keyUp(drill, { key: ' ' })
  await flush()
  await speech.succeed(text)
  await flush()
  fireEvent.keyDown(drill, { key: ' ' })
  await flush()
}

/** Settle the review of the most recent submission and wait for the follow-up loop. */
async function completeReview(port: FollowPort, feed: ReviewFeed): Promise<string> {
  const attemptId = port.created.at(-1)
  if (attemptId === undefined) throw new Error('nothing was submitted')
  const settled = attemptRecord({ id: attemptId, status: 'completed', followUpCount: 0 })
  port.attempts.set(attemptId, settled)
  feed.push({ kind: 'settled', attempt: settled })
  await flush()
  return attemptId
}

describe('Historical playback in the follow-up panel', () => {
  it('cold-reads the stored verdict and prior conversation without sending anything', async () => {
    const feed = new ReviewFeed()
    const port = await renderView({ port: fixturePort(catalog, details, { review: feed }) })
    port.followUps = [
      { role: 'user', text: 'How do I open more crisply?' },
      { role: 'assistant', text: 'Lead with the number, then the proposal.' },
    ]
    await submitTurnKeyboard()
    const attemptId = await completeReview(port, feed)

    expect(phase()).toBe('follow_up_ready')
    expect(port.details).toEqual([attemptId])
    // The frozen timings, verdict, and prior conversation all come from the
    // cold read, not from the (now closed) review stream.
    expect(screen.getByTestId('gd-follow-up-timings').textContent).toBe('Wait 1.8s · Spoke 42.0s')
    expect(screen.getByTestId('gd-follow-up-verdict').textContent)
      .toBe('## Overall\nSolid stance on substation headroom.')
    // Playback shows what the learner actually said, from the stored record.
    expect(screen.getByTestId('gd-follow-up-answer').textContent)
      .toBe('What you said: A hybrid rollout by substation headroom.')
    const log = screen.getByTestId('gd-follow-up-log')
    expect(log.textContent).toContain('How do I open more crisply?')
    expect(log.textContent).toContain('Lead with the number, then the proposal.')
    // Opening an attempt is a read, never a follow-up.
    expect(port.notes).toEqual([])
    expect(port.releases).toEqual([])
  })

  it('advances to the next card on a short Space press in keyboard mode', async () => {
    const feed = new ReviewFeed()
    const port = await renderView({ port: fixturePort(catalog, details, { review: feed }) })
    await submitTurnKeyboard()
    const attemptId = await completeReview(port, feed)
    const title = screen.getByRole('heading', { level: 2 }).textContent

    fireEvent.keyDown(screen.getByTestId('gd-drill'), { key: ' ' })
    await flush()

    expect(screen.getByRole('heading', { level: 2 }).textContent)
      .toBe('Challenging an overstated fast-charging efficiency claim')
    expect(title).toBe('Opening summary on bus fleet turnaround bottlenecks')
    // Leaving the card releases the idle Coach handle.
    expect(port.releases).toEqual([attemptId])
  })
})

describe('Follow-up drafting and note', () => {
  it('opens an unfocused draft, sends it with Space, and renders the streamed reply', async () => {
    const review = new ReviewFeed()
    const follow = new FollowFeed()
    const port = await renderView({ port: fixturePort(catalog, details, { review, follow }) })
    await submitTurnKeyboard()
    await completeReview(port, review)

    fireEvent.click(screen.getByTestId('gd-follow-up-ask'))
    expect(phase()).toBe('follow_up_draft')
    const draft = screen.getByTestId('gd-follow-up-draft') as HTMLTextAreaElement
    expect(document.activeElement).not.toBe(draft)

    fireEvent.change(draft, { target: { value: 'What should I improve?' } })
    fireEvent.keyDown(screen.getByTestId('gd-drill'), { key: ' ' })
    await flush()

    expect(phase()).toBe('follow_up_streaming')
    expect(follow.questions).toEqual(['What should I improve?'])
    follow.push({ kind: 'delta', text: 'Lead with the number. ' })
    await flush()
    expect(screen.getByTestId('gd-follow-up-reply').textContent).toBe('Lead with the number. ')

    follow.push({ kind: 'delta', text: 'Then concede the hub gap.' })
    await flush()
    expect(screen.getByTestId('gd-follow-up-reply').textContent)
      .toBe('Lead with the number. Then concede the hub gap.')

    follow.push({ kind: 'settled', attempt: attemptRecord({ id: port.created[0], followUpCount: 1 }) })
    await flush()

    expect(phase()).toBe('follow_up_ready')
    const log = screen.getByTestId('gd-follow-up-log')
    expect(log.textContent).toContain('What should I improve?')
    expect(log.textContent).toContain('Lead with the number. Then concede the hub gap.')
  })

  it('sends the draft with Enter inside the box and clears it with Esc', async () => {
    const review = new ReviewFeed()
    const follow = new FollowFeed()
    const port = await renderView({ port: fixturePort(catalog, details, { review, follow }) })
    await submitTurnKeyboard()
    await completeReview(port, review)

    fireEvent.click(screen.getByTestId('gd-follow-up-ask'))
    const draft = screen.getByTestId('gd-follow-up-draft') as HTMLTextAreaElement
    draft.focus()
    fireEvent.change(draft, { target: { value: 'Typed question?' } })

    // Shift+Enter stays a newline; Esc clears back to ready.
    expect(fireEvent.keyDown(draft, { key: 'Enter', shiftKey: true })).toBe(true)
    fireEvent.keyDown(draft, { key: 'Escape' })
    expect(phase()).toBe('follow_up_ready')

    fireEvent.click(screen.getByTestId('gd-follow-up-ask'))
    const again = screen.getByTestId('gd-follow-up-draft') as HTMLTextAreaElement
    again.focus()
    fireEvent.change(again, { target: { value: 'Typed question?' } })
    expect(fireEvent.keyDown(again, { key: 'Enter' })).toBe(false)
    await flush()

    expect(follow.questions).toEqual(['Typed question?'])
    expect(phase()).toBe('follow_up_streaming')
  })

  it('returns to ready with the failure message when the follow-up stream fails', async () => {
    const review = new ReviewFeed()
    const follow = new FollowFeed()
    const port = await renderView({ port: fixturePort(catalog, details, { review, follow }) })
    await submitTurnKeyboard()
    await completeReview(port, review)

    fireEvent.click(screen.getByTestId('gd-follow-up-ask'))
    fireEvent.change(screen.getByTestId('gd-follow-up-draft'), { target: { value: 'More?' } })
    fireEvent.keyDown(screen.getByTestId('gd-drill'), { key: ' ' })
    await flush()

    follow.push({ kind: 'failed', message: 'coach timed out' })
    await flush()

    expect(phase()).toBe('follow_up_ready')
    expect(screen.getByTestId('gd-follow-up-notice').textContent).toContain('coach timed out')
  })

  it('saves the personal note through the Host and keeps it on screen', async () => {
    const review = new ReviewFeed()
    const port = await renderView({ port: fixturePort(catalog, details, { review }) })
    await submitTurnKeyboard()
    const attemptId = await completeReview(port, review)

    const note = screen.getByTestId('gd-follow-up-note') as HTMLTextAreaElement
    fireEvent.change(note, { target: { value: 'Remember: phase the swap.' } })
    fireEvent.click(screen.getByTestId('gd-save-note'))
    await flush()

    expect(port.notes).toEqual([{ attemptId, note: 'Remember: phase the swap.' }])
    expect((screen.getByTestId('gd-follow-up-note') as HTMLTextAreaElement).value)
      .toBe('Remember: phase the swap.')
  })
})

describe('Re-drill', () => {
  it('starts the same scenario over and appends a brand-new attempt on submit', async () => {
    const review = new ReviewFeed()
    const port = await renderView({ port: fixturePort(catalog, details, { review }) })
    await submitTurnKeyboard('First answer.')
    const first = await completeReview(port, review)

    fireEvent.click(screen.getByTestId('gd-redrill'))
    await flush()

    expect(phase()).toBe('comprehending')
    expect(screen.queryByTestId('gd-follow-up')).toBeNull()
    expect(screen.queryByTestId('gd-latest-turn')).toBeNull()
    // The old attempt's handle is released; its stored review is not touched.
    expect(port.releases).toEqual([first])

    await submitTurnKeyboard('Second answer.')
    expect(port.submissions).toHaveLength(2)
    expect(port.submissions[1]?.submission.editedTranscript).toBe('Second answer.')
    expect(port.created).toEqual(['attempt-1', 'attempt-2'])
  })
})

describe('Voice follow-up Space semantics', () => {
  /** Render the view in voice mode and reach a completed review. */
  async function reachFollowUpReady(): Promise<{
    port: FollowPort
    speech: FakeSpeech
    audio: FakeAudio
    attemptId: string
  }> {
    const review = new ReviewFeed()
    const speech = createFakeSpeech()
    const audio = createFakeAudio()
    const port = await renderView({
      port: fixturePort(catalog, details, { review }),
      speech: speech.port,
      audio: audio.port,
    })
    await submitTurnVoice(speech)
    const attemptId = await completeReview(port, review)
    return { port, speech, audio, attemptId }
  }

  it('short-presses Space into the next card without recording audio', async () => {
    const { audio, speech } = await reachFollowUpReady()
    const drill = screen.getByTestId('gd-drill')
    const transcriptionCalls = speech.calls.transcribe.length

    fireEvent.keyDown(drill, { key: ' ' })
    expect(phase()).toBe('follow_up_recording')
    advance(200)
    fireEvent.keyUp(drill, { key: ' ' })
    await flush()

    expect(screen.getByRole('heading', { level: 2 }).textContent)
      .toBe('Challenging an overstated fast-charging efficiency claim')
    expect(speech.calls.transcribe).toHaveLength(transcriptionCalls)
    expect(audio.captures.at(-1)?.disposals).toBe(1)
  })

  it('long-presses Space to record, transcribes with automatic language, and drafts the question', async () => {
    const { speech } = await reachFollowUpReady()
    const drill = screen.getByTestId('gd-drill')

    fireEvent.keyDown(drill, { key: ' ' })
    expect(phase()).toBe('follow_up_recording')
    expect(screen.getByTestId('gd-follow-up-recording')).toBeDefined()
    advance(1_000)
    fireEvent.keyUp(drill, { key: ' ' })
    await flush()

    const call = speech.calls.transcribe.at(-1)
    expect(call?.request.language).toBe('auto')
    await speech.succeed('What should I improve?')
    await flush()

    expect(phase()).toBe('follow_up_draft')
    const draft = screen.getByTestId('gd-follow-up-draft') as HTMLTextAreaElement
    expect(draft.value).toBe('What should I improve?')
    // The draft never steals focus: one Space press sends it.
    expect(document.activeElement).toBe(drill)
  })

  it('cancels a recording with Esc, window blur, and a pointer dragged out of the button', async () => {
    const { speech } = await reachFollowUpReady()
    const drill = screen.getByTestId('gd-drill')
    const transcriptionCalls = speech.calls.transcribe.length

    fireEvent.keyDown(drill, { key: ' ' })
    advance(500)
    fireEvent.keyDown(drill, { key: 'Escape' })
    await flush()
    expect(phase()).toBe('follow_up_ready')
    expect(speech.calls.transcribe).toHaveLength(transcriptionCalls)

    fireEvent.keyDown(drill, { key: ' ' })
    advance(500)
    fireEvent(window, new Event('blur'))
    await flush()
    expect(phase()).toBe('follow_up_ready')
    expect(speech.calls.transcribe).toHaveLength(transcriptionCalls)

    const primary = screen.getByTestId('gd-primary')
    fireEvent.pointerDown(primary)
    expect(phase()).toBe('follow_up_recording')
    advance(500)
    fireEvent.pointerOut(primary)
    await flush()
    expect(phase()).toBe('follow_up_ready')
    expect(speech.calls.transcribe).toHaveLength(transcriptionCalls)
  })

  it('auto-stops a follow-up recording at 60 seconds', async () => {
    const { speech } = await reachFollowUpReady()
    const drill = screen.getByTestId('gd-drill')

    fireEvent.keyDown(drill, { key: ' ' })
    advance(60_000)
    await flush()

    expect(phase()).toBe('follow_up_recording')
    expect(speech.calls.transcribe.at(-1)?.request.language).toBe('auto')
    await speech.succeed('A long question.')
    await flush()
    expect(phase()).toBe('follow_up_draft')
  })

  it('keeps arrow navigation open while the follow-up reply streams', async () => {
    const review = new ReviewFeed()
    const follow = new FollowFeed()
    const speech = createFakeSpeech()
    const port = await renderView({
      port: fixturePort(catalog, details, { review, follow }),
      speech: speech.port,
      audio: createFakeAudio().port,
    })
    await submitTurnVoice(speech)
    await completeReview(port, review)

    fireEvent.click(screen.getByTestId('gd-follow-up-ask'))
    fireEvent.change(screen.getByTestId('gd-follow-up-draft'), { target: { value: 'More?' } })
    fireEvent.keyDown(screen.getByTestId('gd-drill'), { key: ' ' })
    await flush()
    expect(phase()).toBe('follow_up_streaming')

    fireEvent.keyDown(screen.getByTestId('gd-drill'), { key: 'ArrowRight' })
    await flush()
    expect(screen.getByRole('heading', { level: 2 }).textContent)
      .toBe('Challenging an overstated fast-charging efficiency claim')
  })
})
