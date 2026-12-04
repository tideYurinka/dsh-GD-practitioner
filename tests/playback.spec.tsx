// @vitest-environment jsdom
/**
 * Client seam: historical cold playback of a Drill Attempt, its personal note,
 * and the dual short/long `Space` follow-up ergonomics.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { SpeechCatalog, TranscriptionRequest } from '@deepseek-ai/dsh-experimental-api-speech-to-text/types'
import type { SpeechProviderId, Transcript } from '@deepseek-ai/dsh-experimental-speech-to-text/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AttemptDetail, DrillAttempt, FollowUpStreamEvent } from '../src/attempt/model'
import type { GdPracticeApi } from '../src/client/api'
import type { AudioCapturePort, AudioRecorder } from '../src/client/audio'
import { ScenarioDrillView } from '../src/client/ScenarioDrillView'
import { en, type NS, type ViewKey } from '../src/client/locale'
import type { SpeechPort } from '../src/client/speech'
import { fileBackedApi } from './helpers/fixture'
import { createWorkspace, type TestWorkspace } from './helpers/workspace'

const PROVIDER = 'sensevoice' as SpeechProviderId

const enT: PropsLocale<typeof NS>['t'] = (key, params) => (en[key as ViewKey] ?? key)
  .replace(/\{(\w+)\}/g, (_match, name: string) => String(params?.[name] ?? ''))

const REVIEW = [
  '## Overall',
  '',
  'The response is 3/6: the trade-off is named but the metric is missing.',
  '',
  '## Upgrades',
  '',
  '- "the trade off is grid load" → "the real constraint is depot grid capacity"',
  '',
  '## Polished spoken version',
  '',
  'The trade-off is real, and the deciding metric is depot grid capacity.',
].join('\n')

function historicalAttempt(overrides: Partial<DrillAttempt> = {}): DrillAttempt {
  return {
    id: 'attempt-historical',
    deckId: 'sample-deck',
    scenarioId: 'sc-01-opening-summary',
    parentSessionId: 'another-outer-session',
    scenarioSnapshot: {
      title: 'Opening summary on bus fleet turnaround bottlenecks',
      stage: 'stage1',
      latestTurnSpeaker: 'Host / Prompt',
      latestTurnText: 'The main operational trade-off...',
      latestTurnRevealedText: 'The main operational trade-off...',
      interruptedEarly: false,
    },
    status: 'completed',
    createdAt: '2026-01-01T00:00:00.000Z',
    lastActiveAt: '2026-01-02T00:00:00.000Z',
    waitTimeMs: 2100,
    speakingTimeMs: 45_600,
    inputMode: 'voice',
    editedTranscript: 'Actually, the trade-off is depot grid capacity.',
    sessionId: 'coach-session',
    followUpCount: 1,
    evaluation: {
      overallSummary: 'Names the trade-off but not the metric.',
      dimensions: [{ key: 'task_response', label: 'Task response', score: 3, comment: 'Add a metric.' }],
      rawMarkdown: REVIEW,
    },
    userNote: 'Reuse: "the binding constraint is…"',
    ...overrides,
  }
}

interface ScriptedApi {
  readonly api: GdPracticeApi
  readonly details: string[]
  readonly questions: Array<{ attemptId: string; text: string }>
  readonly notes: Array<{ attemptId: string; note: string }>
  readonly submitted: number
  readonly released: string[]
  /** Stream the answer to the next follow-up question. */
  answer(attemptId: string, frames: FollowUpStreamEvent[]): void
}

/** Deck browsing stays real; attempts, notes, and follow-ups are scripted. */
function scriptedApi(root: string, decksRoot: string, attempts: DrillAttempt[]): ScriptedApi {
  const base = fileBackedApi(root, decksRoot)
  const store = new Map(attempts.map(attempt => [attempt.id, attempt]))
  const details: string[] = []
  const questions: Array<{ attemptId: string; text: string }> = []
  const notes: Array<{ attemptId: string; note: string }> = []
  const released: string[] = []
  const pending = new Map<string, FollowUpStreamEvent[]>()
  let submitted = 0

  const api: GdPracticeApi = {
    ...base,
    async getAttemptDetail(attemptId): Promise<AttemptDetail> {
      details.push(attemptId)
      const attempt = store.get(attemptId)
      if (attempt === undefined) throw new Error(`attempt "${attemptId}" is not stored`)
      return {
        attempt,
        followUps: [
          { role: 'user', text: 'Which metric should I cite?' },
          { role: 'assistant', text: 'Cite depot grid capacity, because it binds the schedule.' },
        ],
      }
    },
    async *sendFollowUp(attemptId, text): AsyncIterable<FollowUpStreamEvent> {
      questions.push({ attemptId, text })
      const frames = pending.get(attemptId) ?? []
      for (const frame of frames) yield frame
    },
    async updateAttemptNote(attemptId, note) {
      notes.push({ attemptId, note })
      const current = store.get(attemptId)
      if (current === undefined) throw new Error(`attempt "${attemptId}" is not stored`)
      const next: DrillAttempt = { ...current }
      if (note.trim() === '') delete next.userNote
      else next.userNote = note
      store.set(attemptId, next)
      return next
    },
    async submitDrillAttempt(input) {
      submitted += 1
      const attempt = await base.submitDrillAttempt(input)
      store.set(attempt.id, attempt)
      return attempt
    },
    async releaseAttemptHandle(attemptId) {
      released.push(attemptId)
      return false
    },
    async *followAttemptStream() {},
  }

  return {
    api,
    details,
    questions,
    notes,
    released,
    get submitted() { return submitted },
    answer(attemptId, frames) {
      pending.set(attemptId, frames)
    },
  }
}

class FakeRecorder implements AudioRecorder {
  disposed = false
  amplitude(): number { return 0.3 }
  async stop(): Promise<Uint8Array> { return new Uint8Array([82, 73, 70, 70]) }
  dispose(): void { this.disposed = true }
}

function audioPort(): AudioCapturePort & { recorders: FakeRecorder[] } {
  const recorders: FakeRecorder[] = []
  return {
    recorders,
    probe: async () => 'ready',
    request: async () => 'ready',
    start: async () => {
      const recorder = new FakeRecorder()
      recorders.push(recorder)
      return recorder
    },
  }
}

function catalog(): SpeechCatalog {
  return {
    providers: [{
      id: PROVIDER,
      name: 'SenseVoice Small',
      location: 'host-local',
      languages: ['en', 'zh'],
      preparation: { phase: 'ready' },
    }],
    selection: { providerId: PROVIDER, language: 'auto' },
    maxAudioBytes: 4 * 1024 * 1024,
    maxDurationSeconds: 60,
  } as SpeechCatalog
}

function speechPort(): SpeechPort & { requests: TranscriptionRequest[] } {
  const requests: TranscriptionRequest[] = []
  return {
    requests,
    catalog: async () => catalog(),
    follow: () => () => {},
    configure: async () => {},
    prepare: async () => {},
    cancelPreparation: async () => {},
    transcribe: async (request: TranscriptionRequest): Promise<Transcript> => {
      requests.push(request)
      return { text: 'Which metric anchors the comparison?', audioSeconds: 1, inferenceSeconds: 0.1 }
    },
  }
}

function playback(): HTMLElement {
  return screen.getByTestId('gd-playback')
}

function followUp(): HTMLElement {
  return screen.getByTestId('gd-follow-up')
}

/** Real-time wait for the gestures whose timers must not be faked. */
async function sleep(ms: number): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => { setTimeout(resolve, ms) })
  })
}

async function flush(): Promise<void> {
  await act(async () => {
    for (let index = 0; index < 10; index++) await Promise.resolve()
  })
}

describe('Historical Drill Attempt playback', () => {
  let workspace: TestWorkspace | undefined

  afterEach(async () => {
    cleanup()
    vi.useRealTimers()
    window.localStorage.clear()
    await workspace?.cleanup()
    workspace = undefined
  })

  interface MountOptions {
    attempt?: DrillAttempt
    openAttemptId?: string
    onOpenAttempt?: (attemptId: string | undefined) => void
    speech?: SpeechPort
    audio?: AudioCapturePort
    fakeTimers?: boolean
  }

  async function mount(options: MountOptions = {}): Promise<ScriptedApi> {
    workspace = await createWorkspace()
    const scripted = scriptedApi(
      workspace.root,
      workspace.decksRoot,
      [options.attempt ?? historicalAttempt()],
    )
    render(
      <ScenarioDrillView
        api={scripted.api}
        sessionId="a-different-outer-session"
        t={enT}
        openAttemptId={options.openAttemptId ?? 'attempt-historical'}
        onOpenAttempt={options.onOpenAttempt}
        speech={options.speech}
        audio={options.audio}
      />,
    )
    await screen.findByTestId('gd-playback')
    // Wait for the deck overview so neighbour navigation has a real index.
    await screen.findByRole('button', { name: /Challenging an overstated fast-charging/ })
    if (options.fakeTimers !== false) vi.useFakeTimers()
    return scripted
  }

  it('cold-reads the frozen timers, transcript, review, history, and note', async () => {
    const scripted = await mount({ fakeTimers: false })

    expect(playback()).toHaveAttribute('data-status', 'completed')
    expect(screen.getByTestId('gd-timer')).toHaveTextContent('00:45.6')
    expect(screen.getByTestId('gd-frozen-wait')).toHaveTextContent('Wait 2.1s')
    expect(screen.getByTestId('gd-playback-transcript'))
      .toHaveTextContent('Actually, the trade-off is depot grid capacity.')
    const panel = screen.getByTestId('gd-review-panel')
    expect(within(panel).getByTestId('gd-review')).toHaveTextContent('The response is 3/6')

    const history = screen.getByTestId('gd-follow-up-history')
    expect(history).toHaveTextContent('Which metric should I cite?')
    expect(history).toHaveTextContent('Cite depot grid capacity')

    const note = screen.getByTestId('gd-user-note')
    expect(note).toHaveValue('Reuse: "the binding constraint is…"')
    expect(followUp()).toHaveAttribute('data-phase', 'follow_up_ready')

    // Cold playback: the record was read once and nothing woke an Agent.
    expect(scripted.details).toEqual(['attempt-historical'])
    expect(scripted.questions).toEqual([])
    // The attempt belongs to a different outer host Session, which never
    // restricts playback.
    expect(playback()).toHaveTextContent('Opening summary on bus fleet turnaround bottlenecks')
  })

  it('saves the personal note through updateAttemptNote and clears it when emptied', async () => {
    const scripted = await mount({ fakeTimers: false })
    const note = screen.getByTestId('gd-user-note')

    fireEvent.change(note, { target: { value: 'Swap "trade-off" for "binding constraint".' } })
    fireEvent.click(screen.getByTestId('gd-note-save'))
    await waitFor(() => {
      expect(scripted.notes).toEqual([{
        attemptId: 'attempt-historical',
        note: 'Swap "trade-off" for "binding constraint".',
      }])
    })
    expect(await screen.findByTestId('gd-note-status')).toHaveTextContent('Note saved')

    fireEvent.change(screen.getByTestId('gd-user-note'), { target: { value: '' } })
    fireEvent.click(screen.getByTestId('gd-note-save'))
    await waitFor(() => {
      expect(scripted.notes.at(-1)).toEqual({ attemptId: 'attempt-historical', note: '' })
    })
  })

  it('records a follow-up on a long Space press and sends it from the unfocused draft', async () => {
    const audio = audioPort()
    const speech = speechPort()
    const scripted = await mount({ audio, speech, fakeTimers: false })

    fireEvent.keyDown(playback(), { key: ' ' })
    await sleep(400)
    expect(followUp()).toHaveAttribute('data-phase', 'follow_up_recording')
    expect(screen.getByTestId('gd-follow-up-recording')).toHaveTextContent('Recording… 0s')

    fireEvent.keyUp(playback(), { key: ' ' })
    await flush()
    await waitFor(() => { expect(speech.requests).toHaveLength(1) })
    expect(speech.requests[0]?.language).toBe('auto')
    await waitFor(() => { expect(followUp()).toHaveAttribute('data-phase', 'follow_up_draft') })

    const draft = screen.getByTestId('gd-follow-up-draft')
    expect(draft).toHaveValue('Which metric anchors the comparison?')
    expect(draft).not.toHaveFocus()

    scripted.answer('attempt-historical', [
      { type: 'delta', text: 'Cite depot grid ' },
      { type: 'delta', text: 'capacity.' },
      {
        type: 'attempt',
        attempt: historicalAttempt({ followUpCount: 2, lastActiveAt: '2026-01-03T00:00:00.000Z' }),
      },
    ])

    fireEvent.keyDown(playback(), { key: ' ' })
    await flush()
    await waitFor(() => {
      expect(scripted.questions).toEqual([{
        attemptId: 'attempt-historical',
        text: 'Which metric anchors the comparison?',
      }])
    })
    await waitFor(() => { expect(followUp()).toHaveAttribute('data-phase', 'follow_up_ready') })
    const history = screen.getByTestId('gd-follow-up-history')
    expect(history).toHaveTextContent('Which metric anchors the comparison?')
    expect(history).toHaveTextContent('Cite depot grid capacity.')
    // The locked Turn 1 review is untouched by the follow-up answer.
    expect(within(screen.getByTestId('gd-review-panel')).getByTestId('gd-review'))
      .toHaveTextContent('The response is 3/6')
  })

  it('stops a follow-up recording at the 60 second cap', async () => {
    const audio = audioPort()
    const speech = speechPort()
    await mount({ audio, speech })

    fireEvent.keyDown(playback(), { key: ' ' })
    act(() => { vi.advanceTimersByTime(400) })
    await flush()
    expect(followUp()).toHaveAttribute('data-phase', 'follow_up_recording')

    act(() => { vi.advanceTimersByTime(60_000) })
    await flush()

    expect(followUp()).toHaveAttribute('data-phase', 'follow_up_draft')
    expect(speech.requests).toHaveLength(1)
    expect(speech.requests[0]?.language).toBe('auto')
    expect(audio.recorders).toHaveLength(1)
  })

  it('cancels a recording on Escape and on window blur without transcribing', async () => {
    const audio = audioPort()
    const speech = speechPort()
    await mount({ audio, speech, fakeTimers: false })

    fireEvent.keyDown(playback(), { key: ' ' })
    await sleep(400)
    expect(followUp()).toHaveAttribute('data-phase', 'follow_up_recording')
    fireEvent.keyDown(playback(), { key: 'Escape' })
    await flush()
    expect(followUp()).toHaveAttribute('data-phase', 'follow_up_ready')
    expect(screen.getByTestId('gd-voice-hint')).toHaveTextContent('Recording cancelled')

    fireEvent.keyDown(playback(), { key: ' ' })
    await sleep(400)
    expect(followUp()).toHaveAttribute('data-phase', 'follow_up_recording')
    await act(async () => {
      window.dispatchEvent(new Event('blur'))
      await Promise.resolve()
    })
    expect(followUp()).toHaveAttribute('data-phase', 'follow_up_ready')
    expect(speech.requests).toHaveLength(0)
    for (const recorder of audio.recorders) expect(recorder.disposed).toBe(true)
  })

  it('cancels a recording whose pointer is dragged off the button', async () => {
    const audio = audioPort()
    const speech = speechPort()
    await mount({ audio, speech, fakeTimers: false })

    const primary = screen.getByTestId('gd-follow-up-primary')
    fireEvent.pointerDown(primary)
    await sleep(400)
    expect(followUp()).toHaveAttribute('data-phase', 'follow_up_recording')

    fireEvent.pointerOut(primary)
    await flush()

    expect(followUp()).toHaveAttribute('data-phase', 'follow_up_ready')
    expect(screen.getByTestId('gd-voice-hint')).toHaveTextContent('Recording cancelled')
    expect(speech.requests).toHaveLength(0)
    expect(audio.recorders[0]?.disposed).toBe(true)
  })

  it('offers no follow-up question until the attempt is scored', async () => {
    await mount({
      fakeTimers: false,
      attempt: historicalAttempt({
        status: 'failed',
        failureReason: 'coach_error',
        evaluation: undefined,
      }),
    })

    expect(screen.getByTestId('gd-review-panel')).toHaveAttribute('data-status', 'failed')
    expect(followUp()).toHaveAttribute('data-ask', 'false')
    expect(screen.queryByTestId('gd-follow-up-primary')).not.toBeInTheDocument()
    // The note stays editable on an unfinished attempt.
    expect(screen.getByTestId('gd-user-note')).toBeInTheDocument()

    fireEvent.keyDown(playback(), { key: ' ' })
    await sleep(400)
    fireEvent.keyUp(playback(), { key: ' ' })
    await flush()
    expect(followUp()).toHaveAttribute('data-phase', 'follow_up_ready')
  })

  it('short-presses Space to move to the next visible scenario card', async () => {
    const opened: Array<string | undefined> = []
    await mount({ fakeTimers: false, onOpenAttempt: attemptId => { opened.push(attemptId) } })

    fireEvent.keyDown(playback(), { key: ' ' })
    fireEvent.keyUp(playback(), { key: ' ' })

    // Playback closes and the deck's next scenario takes the right pane.
    expect(await screen.findByTestId('gd-drill')).toHaveAttribute('data-phase', 'comprehending')
    expect(await screen.findByRole('heading', {
      level: 2,
      name: 'Challenging an overstated fast-charging efficiency claim',
    })).toBeInTheDocument()
    expect(opened).toEqual([undefined])
  })

  it('re-drills the scenario as a fresh comprehending run with a new attempt', async () => {
    const scripted = await mount({ fakeTimers: false })
    expect(followUp()).toHaveAttribute('data-phase', 'follow_up_ready')

    fireEvent.click(await screen.findByTestId('gd-redrill'))
    await flush()

    const drill = await screen.findByTestId('gd-drill')
    expect(drill).toHaveAttribute('data-phase', 'comprehending')
    expect(screen.queryByTestId('gd-playback')).not.toBeInTheDocument()
    expect(screen.queryByTestId('gd-review-panel')).not.toBeInTheDocument()

    // A fresh submission appends a new attempt without touching the old record.
    fireEvent.click(screen.getByTestId('gd-primary'))
    fireEvent.click(screen.getByRole('button', { name: 'Skip reveal' }))
    fireEvent.click(screen.getByTestId('gd-primary'))
    const box = screen.getByRole('textbox')
    fireEvent.change(box, { target: { value: 'A second take on the same scenario.' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => { expect(scripted.submitted).toBe(1) })
    expect(scripted.details).toEqual(['attempt-historical'])
  })

  it('disposes the idle Coach handle when playback closes', async () => {
    const opened: Array<string | undefined> = []
    const scripted = await mount({ fakeTimers: false, onOpenAttempt: id => { opened.push(id) } })

    fireEvent.click(screen.getByTestId('gd-playback-close'))
    await waitFor(() => { expect(opened).toEqual([undefined]) })
    await waitFor(() => { expect(scripted.released).toContain('attempt-historical') })
    expect(await screen.findByTestId('gd-drill')).toBeInTheDocument()
  })

  it('shows an archived scenario without offering a re-drill', async () => {
    await mount({
      fakeTimers: false,
      attempt: historicalAttempt({ scenarioId: 'sc-removed-from-deck' }),
    })
    expect(screen.getByTestId('gd-playback')).toHaveAttribute('data-status', 'completed')
    expect(screen.getByText('This scenario is no longer in the deck.')).toBeInTheDocument()
    expect(screen.queryByTestId('gd-redrill')).not.toBeInTheDocument()
  })

  it('keeps the empty history readable when no follow-up was ever asked', async () => {
    workspace = await createWorkspace()
    const base = fileBackedApi(workspace.root, workspace.decksRoot)
    const api: GdPracticeApi = {
      ...base,
      async getAttemptDetail() {
        return { attempt: historicalAttempt({ followUpCount: 0 }), followUps: [] }
      },
    }
    render(
      <ScenarioDrillView api={api} sessionId="outer" t={enT} openAttemptId="attempt-historical" />,
    )
    expect(await screen.findByText('No follow-up questions yet.')).toBeInTheDocument()
    expect(screen.getByTestId('gd-follow-up')).toHaveAttribute('data-phase', 'follow_up_ready')
  })
})
