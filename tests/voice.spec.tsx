// @vitest-environment jsdom
/**
 * Client seam: Push-to-Talk voice capture, transcription states, keyboard
 * degradation, and microphone cleanup driven through `<ScenarioDrillView />`
 * with stubbed speech and audio ports.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { SpeechCatalog, TranscriptionRequest } from '@deepseek-ai/dsh-experimental-api-speech-to-text/types'
import type { SpeechProviderId, Transcript } from '@deepseek-ai/dsh-experimental-speech-to-text/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AudioCapturePort, AudioRecorder, MicStatus } from '../src/client/audio'
import { AudioCaptureError, createBrowserAudioCapture, encodeWave } from '../src/client/audio'
import { waveLevelOf, type DrillSubmission } from '../src/client/drill'
import { en, type ViewKey } from '../src/client/locale'
import { ScenarioDrillView } from '../src/client/ScenarioDrillView'
import type { SpeechPort } from '../src/client/speech'
import type { DrillPreferences } from '../src/settings'
import { fileBackedApi } from './helpers/fixture'
import { createWorkspace, type TestWorkspace } from './helpers/workspace'

const PROVIDER = 'sensevoice' as SpeechProviderId
const SECOND_PROVIDER = 'cloud-asr' as SpeechProviderId
const OPENING_HEADING = 'Opening summary on bus fleet turnaround bottlenecks'

const enT: PropsLocale<typeof NS>['t'] = (key, params) => (en[key as ViewKey] ?? key)
  .replace(/\{(\w+)\}/g, (_match, name: string) => String(params?.[name] ?? ''))

/** The locale namespace string fixed by the plugin. */
const NS = 'gd-practice'

function providerView(
  id: SpeechProviderId,
  name: string,
  phase: SpeechCatalog['providers'][number]['preparation']['phase'],
): SpeechCatalog['providers'][number] {
  return {
    id,
    name,
    location: 'host-local',
    languages: ['en', 'zh'],
    preparation: phase === 'downloading'
      ? { phase, resource: 'model', completedBytes: 50, totalBytes: 100 }
      : { phase },
  } as SpeechCatalog['providers'][number]
}

function catalogOf(
  phase: SpeechCatalog['providers'][number]['preparation']['phase'] = 'ready',
  providers: SpeechCatalog['providers'] = [providerView(PROVIDER, 'SenseVoice Small', phase)],
  maxDurationSeconds = 120,
): SpeechCatalog {
  return {
    providers,
    selection: { providerId: providers[0]?.id ?? PROVIDER, language: 'auto' },
    maxAudioBytes: 4 * 1024 * 1024,
    maxDurationSeconds,
  }
}

class FakeRecorder implements AudioRecorder {
  level = 0.5
  stopped = false
  disposed = false
  readonly bytes = new Uint8Array([82, 73, 70, 70, 36, 0, 0, 0, 87, 65, 86, 69])

  amplitude(): number {
    return this.level
  }

  async stop(): Promise<Uint8Array> {
    this.stopped = true
    return this.bytes
  }

  dispose(): void {
    this.disposed = true
  }
}

interface FakeAudio extends AudioCapturePort {
  recorders: FakeRecorder[]
  probe: ReturnType<typeof vi.fn>
  request: ReturnType<typeof vi.fn>
}

function audioPort(options: { status?: MicStatus; failStart?: boolean } = {}): FakeAudio {
  const recorders: FakeRecorder[] = []
  return {
    recorders,
    probe: vi.fn(async () => options.status ?? 'ready'),
    request: vi.fn(async () => options.status ?? 'ready'),
    start: vi.fn(async () => {
      if (options.failStart === true) throw new AudioCaptureError('permission')
      const recorder = new FakeRecorder()
      recorders.push(recorder)
      return recorder
    }),
  }
}

interface FakeSpeech extends SpeechPort {
  requests: TranscriptionRequest[]
  signals: AbortSignal[]
  catalog: ReturnType<typeof vi.fn>
  follow: ReturnType<typeof vi.fn>
  prepare: ReturnType<typeof vi.fn>
  cancelPreparation: ReturnType<typeof vi.fn>
  transcribe: ReturnType<typeof vi.fn>
}

interface SpeechOptions {
  catalog?: SpeechCatalog
  preparedCatalog?: SpeechCatalog
  handler?: (request: TranscriptionRequest, signal: AbortSignal) => Promise<Transcript>
}

function speechPort(options: SpeechOptions = {}): FakeSpeech {
  let catalog = options.catalog ?? catalogOf()
  let listener: ((next: SpeechCatalog) => void) | undefined
  const requests: TranscriptionRequest[] = []
  const signals: AbortSignal[] = []
  const fallback = async (): Promise<Transcript> => ({ text: 'A transcribed answer.', audioSeconds: 1, inferenceSeconds: 0.2 })
  const handler = options.handler ?? fallback
  const port: FakeSpeech = {
    requests,
    signals,
    catalog: vi.fn(async () => catalog),
    follow: vi.fn((next: (value: SpeechCatalog) => void) => {
      listener = next
      return () => { listener = undefined }
    }),
    configure: vi.fn(async () => undefined),
    prepare: vi.fn(async () => {
      catalog = options.preparedCatalog ?? catalogOf()
      listener?.(catalog)
    }),
    cancelPreparation: vi.fn(async () => undefined),
    transcribe: vi.fn((request: TranscriptionRequest, signal: AbortSignal) => {
      requests.push(request)
      signals.push(signal)
      return handler(request, signal)
    }),
  }
  return port
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function drill(): HTMLElement {
  return screen.getByTestId('gd-drill')
}

function timer(): HTMLElement {
  return screen.getByTestId('gd-timer')
}

function primary(): HTMLElement {
  return screen.getByTestId('gd-primary')
}

async function flush(): Promise<void> {
  await act(async () => {
    for (let index = 0; index < 10; index++) await Promise.resolve()
  })
}

function advance(ms: number): void {
  act(() => { vi.advanceTimersByTime(ms) })
}

async function reachWaiting(): Promise<void> {
  fireEvent.click(primary())
  fireEvent.click(screen.getByRole('button', { name: 'Skip reveal' }))
}

async function hold(key: ' ' | 'Enter' = ' ', ms = 1000): Promise<void> {
  fireEvent.keyDown(drill(), { key })
  await flush()
  if (ms > 0) advance(ms)
  fireEvent.keyUp(drill(), { key })
  await flush()
}

interface MountOptions {
  speech?: SpeechPort
  audio?: AudioCapturePort
  preferences?: DrillPreferences
  onSubmitAttempt?: (submission: DrillSubmission) => void
  fakeTimers?: boolean
}

describe('Scenario Drill voice input', () => {
  let workspace: TestWorkspace | undefined

  afterEach(async () => {
    cleanup()
    vi.useRealTimers()
    window.localStorage.clear()
    await workspace?.cleanup()
    workspace = undefined
  })

  async function mount(options: MountOptions = {}): Promise<{ unmount: () => void }> {
    workspace = await createWorkspace()
    const api = fileBackedApi(workspace.root, workspace.decksRoot, options.preferences)
    const view = render(
      <ScenarioDrillView
        sessionId="test-session"
        api={api}
        t={enT}
        speech={options.speech}
        audio={options.audio}
        onSubmitAttempt={options.onSubmitAttempt}
      />,
    )
    await screen.findByRole('heading', { level: 2, name: OPENING_HEADING })
    await screen.findByTestId('gd-voice-status')
    await waitFor(() => {
      expect(screen.getByTestId('gd-voice-status')).not.toHaveTextContent('Checking voice input…')
    })
    if (options.fakeTimers !== false) vi.useFakeTimers()
    return { unmount: view.unmount }
  }

  it('probes the microphone and speech readiness on mount and shows the provider bar', async () => {
    const speech = speechPort()
    const audio = audioPort()
    await mount({ speech, audio, fakeTimers: false })

    expect(speech.catalog).toHaveBeenCalledTimes(1)
    expect(audio.probe).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('gd-voice-status')).toHaveTextContent('Voice ready')
    expect(screen.getByLabelText('Speech provider')).toHaveValue(PROVIDER)
    expect(screen.queryByTestId('gd-mic-allow')).not.toBeInTheDocument()
  })

  it('records on hold, excludes ASR latency from speaking time, and submits unfocused with Space', async () => {
    const onSubmitAttempt = vi.fn()
    const pending = deferred<Transcript>()
    const speech = speechPort({ handler: () => pending.promise })
    const audio = audioPort()
    await mount({ speech, audio, onSubmitAttempt })
    await reachWaiting()

    await hold(' ', 1000)

    expect(drill()).toHaveAttribute('data-phase', 'transcribing')
    expect(timer()).toHaveTextContent('00:01.0')
    expect(screen.getByTestId('gd-frozen-wait')).toHaveTextContent('Wait 0.0s')
    expect(screen.getByTestId('gd-primary')).toHaveTextContent('Transcribing…')
    expect(speech.requests).toHaveLength(1)
    expect(speech.requests[0]?.language).toBe('en')
    expect(speech.requests[0]?.providerId).toBe(PROVIDER)
    expect(Buffer.from(speech.requests[0]?.audioBase64 ?? '', 'base64').subarray(0, 4).toString('ascii'))
      .toBe('RIFF')

    advance(5000)
    expect(timer()).toHaveTextContent('00:01.0')

    act(() => { pending.resolve({ text: 'A transcribed answer.', audioSeconds: 1, inferenceSeconds: 0.2 }) })
    await flush()

    expect(drill()).toHaveAttribute('data-phase', 'editing')
    expect(timer()).toHaveTextContent('00:01.0')
    expect(screen.getByTestId('gd-transcript')).toHaveValue('A transcribed answer.')
    expect(document.activeElement).toBe(drill())
    expect(screen.getByTestId('gd-next')).toBeDisabled()
    fireEvent.keyDown(drill(), { key: 'ArrowRight' })
    expect(screen.getByTestId('gd-drill')).toHaveAttribute('aria-label', 'Opening summary on bus fleet turnaround bottlenecks')

    await hold(' ', 0)
    expect(onSubmitAttempt).toHaveBeenCalledTimes(1)
    expect(onSubmitAttempt).toHaveBeenCalledWith(expect.objectContaining({
      inputMode: 'voice',
      waitTimeMs: 0,
      speakingTimeMs: 1000,
      interruptedEarly: false,
      rawTranscript: 'A transcribed answer.',
      editedTranscript: 'A transcribed answer.',
    }))
  })

  it('shows the live waveform while the microphone is recording', async () => {
    const speech = speechPort({ handler: () => new Promise<Transcript>(() => undefined) })
    const audio = audioPort()
    await mount({ speech, audio })
    await reachWaiting()

    fireEvent.keyDown(drill(), { key: ' ' })
    await flush()
    advance(600)

    const recorder = audio.recorders[0]
    if (recorder === undefined) throw new Error('recorder was not started')
    recorder.level = 0.64
    advance(160)
    const waveform = screen.getByTestId('gd-waveform')
    expect(waveform).toHaveAttribute('data-live', 'true')
    expect(waveform).toHaveAttribute('data-level', String(waveLevelOf(0.64)))

    fireEvent.keyUp(drill(), { key: ' ' })
    await flush()
  })

  it('guards accidental taps shorter than 400ms without calling transcription', async () => {
    const speech = speechPort()
    const audio = audioPort()
    await mount({ speech, audio })
    await reachWaiting()

    await hold(' ', 300)

    expect(drill()).toHaveAttribute('data-phase', 'waiting')
    expect(screen.getByTestId('gd-voice-hint')).toHaveTextContent('Hold a little longer to record')
    expect(speech.transcribe).not.toHaveBeenCalled()
    expect(audio.recorders[0]?.disposed).toBe(true)

    advance(1000)
    expect(timer()).toHaveTextContent('1.3s')
  })

  it('keeps the WAV and offers retry after an empty transcription', async () => {
    const speech = speechPort({
      handler: async () => ({ text: '', audioSeconds: 1, inferenceSeconds: 0.2 }),
    })
    const audio = audioPort()
    await mount({ speech, audio })
    await reachWaiting()
    await hold()

    expect(drill()).toHaveAttribute('data-phase', 'editing')
    expect(screen.getByTestId('gd-transcript-error')).toHaveTextContent('No speech recognized')
    expect(screen.getByTestId('gd-retry-transcription')).toBeInTheDocument()

    speech.transcribe.mockImplementation(async () => ({ text: 'Now recognized.', audioSeconds: 1, inferenceSeconds: 0.2 }))
    fireEvent.click(screen.getByTestId('gd-retry-transcription'))
    await flush()

    expect(speech.transcribe).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('gd-transcript')).toHaveValue('Now recognized.')
    expect(screen.queryByTestId('gd-transcript-error')).not.toBeInTheDocument()
  })

  it('keeps the WAV and offers retry after a failed transcription', async () => {
    const speech = speechPort({ handler: async () => { throw new Error('provider offline') } })
    const audio = audioPort()
    await mount({ speech, audio })
    await reachWaiting()
    await hold()

    expect(drill()).toHaveAttribute('data-phase', 'editing')
    expect(screen.getByTestId('gd-transcript-error')).toHaveTextContent('provider offline')

    speech.transcribe.mockImplementation(async () => ({ text: 'Recovered text.', audioSeconds: 1, inferenceSeconds: 0.2 }))
    fireEvent.click(screen.getByTestId('gd-retry-transcription'))
    await flush()

    expect(screen.getByTestId('gd-transcript')).toHaveValue('Recovered text.')
  })

  it('cancels an in-flight transcription with Esc and keeps the recording for retry', async () => {
    const pending = deferred<Transcript>()
    const speech = speechPort({ handler: () => pending.promise })
    const audio = audioPort()
    await mount({ speech, audio })
    await reachWaiting()
    await hold()

    expect(drill()).toHaveAttribute('data-phase', 'transcribing')
    fireEvent.keyDown(drill(), { key: 'Escape' })
    await flush()

    expect(drill()).toHaveAttribute('data-phase', 'editing')
    expect(speech.signals[0]?.aborted).toBe(true)
    expect(screen.getByTestId('gd-retry-transcription')).toBeInTheDocument()
    expect(screen.getByTestId('gd-rerecord')).toBeInTheDocument()

    speech.transcribe.mockImplementation(async () => ({ text: 'Retried.', audioSeconds: 1, inferenceSeconds: 0.2 }))
    fireEvent.click(screen.getByTestId('gd-retry-transcription'))
    await flush()
    expect(screen.getByTestId('gd-transcript')).toHaveValue('Retried.')
  })

  it('stops the microphone and transcription on window blur while holding to speak', async () => {
    const speech = speechPort({ handler: () => new Promise<Transcript>(() => undefined) })
    const audio = audioPort()
    await mount({ speech, audio })
    await reachWaiting()

    fireEvent.keyDown(drill(), { key: ' ' })
    await flush()
    advance(600)
    expect(drill()).toHaveAttribute('data-phase', 'speaking')

    act(() => { window.dispatchEvent(new Event('blur')) })
    await flush()

    expect(drill()).toHaveAttribute('data-phase', 'waiting')
    expect(audio.recorders[0]?.disposed).toBe(true)
    expect(speech.transcribe).not.toHaveBeenCalled()
  })

  it('stops the microphone when the DSH tab is hidden', async () => {
    const speech = speechPort({ handler: () => new Promise<Transcript>(() => undefined) })
    const audio = audioPort()
    await mount({ speech, audio })
    await reachWaiting()

    fireEvent.keyDown(drill(), { key: ' ' })
    await flush()
    advance(600)

    const original = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState')
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    await flush()
    if (original === undefined) delete (document as { visibilityState?: string }).visibilityState
    else Object.defineProperty(Document.prototype, 'visibilityState', original)

    expect(drill()).toHaveAttribute('data-phase', 'waiting')
    expect(audio.recorders[0]?.disposed).toBe(true)
    expect(speech.transcribe).not.toHaveBeenCalled()
  })

  it('releases the microphone and stops transcription on unmount', async () => {
    const pending = deferred<Transcript>()
    const speech = speechPort({ handler: () => pending.promise })
    const audio = audioPort()
    const view = await mount({ speech, audio })
    await reachWaiting()

    const mountedDrill = drill()
    fireEvent.keyDown(mountedDrill, { key: ' ' })
    await flush()
    advance(600)

    view.unmount()
    await flush()

    expect(audio.recorders[0]?.disposed).toBe(true)
    expect(speech.transcribe).not.toHaveBeenCalled()
  })

  it('degrades to keyboard mode when microphone permission is denied', async () => {
    const speech = speechPort()
    const audio = audioPort({ status: 'denied' })
    await mount({ speech, audio })

    expect(screen.getByTestId('gd-voice-status')).toHaveTextContent('Microphone blocked — keyboard mode')
    expect(screen.getByTestId('gd-voice-status')).toHaveAttribute('data-mode', 'keyboard')

    fireEvent.click(primary())
    fireEvent.click(screen.getByRole('button', { name: 'Skip reveal' }))
    await hold(' ', 1000)

    expect(drill()).toHaveAttribute('data-phase', 'speaking')
    expect(screen.getByRole('textbox')).toBeInTheDocument()
    expect(speech.transcribe).not.toHaveBeenCalled()
  })

  it('prepares an unprepared provider and then enables voice mode', async () => {
    const speech = speechPort({
      catalog: catalogOf('unprepared'),
      preparedCatalog: catalogOf('ready'),
    })
    const audio = audioPort()
    await mount({ speech, audio, fakeTimers: false })

    expect(screen.getByTestId('gd-voice-status')).toHaveTextContent('Voice model not prepared')
    expect(screen.getByTestId('gd-voice-status')).toHaveAttribute('data-mode', 'keyboard')

    fireEvent.click(screen.getByTestId('gd-voice-prepare'))
    await waitFor(() => {
      expect(screen.getByTestId('gd-voice-status')).toHaveTextContent('Voice ready')
    })
    expect(speech.prepare).toHaveBeenCalledWith(PROVIDER)
    expect(screen.getByTestId('gd-voice-status')).toHaveAttribute('data-mode', 'voice')
  })

  it('records through the primary button pointer hold and discards sub-400ms presses', async () => {
    const speech = speechPort()
    const audio = audioPort()
    await mount({ speech, audio })
    await reachWaiting()

    fireEvent.pointerDown(primary())
    await flush()
    advance(250)
    fireEvent.pointerUp(primary())
    await flush()
    expect(drill()).toHaveAttribute('data-phase', 'waiting')
    expect(speech.transcribe).not.toHaveBeenCalled()

    fireEvent.pointerDown(primary())
    await flush()
    advance(1000)
    fireEvent.pointerUp(primary())
    await flush()
    expect(speech.transcribe).toHaveBeenCalledTimes(1)
    expect(drill()).toHaveAttribute('data-phase', 'editing')
  })

  it('abandons a pointer hold that leaves the primary button instead of recording forever', async () => {
    const speech = speechPort()
    const audio = audioPort()
    await mount({ speech, audio })
    await reachWaiting()

    fireEvent.pointerDown(primary())
    await flush()
    advance(1000)
    expect(drill()).toHaveAttribute('data-phase', 'speaking')

    // A mouse release outside the button never fires `pointerup`, so the hold
    // has to end here: the microphone closes and nothing is transcribed.
    fireEvent.pointerOut(primary(), { pointerType: 'mouse' })
    await flush()

    expect(drill()).toHaveAttribute('data-phase', 'waiting')
    expect(audio.recorders[0]?.disposed).toBe(true)
    expect(speech.transcribe).not.toHaveBeenCalled()

    // A later release outside the button is not a second terminal action.
    fireEvent.pointerUp(primary())
    await flush()
    expect(drill()).toHaveAttribute('data-phase', 'waiting')
    expect(speech.transcribe).not.toHaveBeenCalled()
  })

  it('keeps a touch hold alive when a pointerout is synthesized', async () => {
    const speech = speechPort()
    const audio = audioPort()
    await mount({ speech, audio })
    await reachWaiting()

    fireEvent.pointerDown(primary(), { pointerType: 'touch' })
    await flush()
    advance(1000)
    fireEvent.pointerOut(primary(), { pointerType: 'touch' })
    await flush()

    // Touch keeps an implicit pointer capture, so the hold is still recording.
    expect(drill()).toHaveAttribute('data-phase', 'speaking')
    fireEvent.pointerUp(primary(), { pointerType: 'touch' })
    await flush()
    expect(drill()).toHaveAttribute('data-phase', 'editing')
    expect(speech.transcribe).toHaveBeenCalledTimes(1)
  })

  it('interrupts a running reveal with Push-to-Talk and freezes the revealed prefix', async () => {
    const speech = speechPort()
    const audio = audioPort()
    await mount({ speech, audio })

    fireEvent.click(primary())
    advance(100)
    fireEvent.keyDown(drill(), { key: ' ' })
    await flush()
    expect(drill()).toHaveAttribute('data-phase', 'revealing')
    fireEvent.keyUp(drill(), { key: ' ' })

    advance(400)
    await hold(' ', 600)

    expect(speech.transcribe).toHaveBeenCalledTimes(1)
    expect(drill()).toHaveAttribute('data-phase', 'editing')
    expect(screen.getByText('Interrupted early')).toBeInTheDocument()
  })

  it('keeps the reveal running when an interruption tap is shorter than 400ms', async () => {
    const speech = speechPort()
    const audio = audioPort()
    await mount({ speech, audio })

    fireEvent.click(primary())
    advance(400)
    fireEvent.keyDown(drill(), { key: ' ' })
    await flush()
    advance(350)
    fireEvent.keyUp(drill(), { key: ' ' })
    await flush()

    expect(drill()).toHaveAttribute('data-phase', 'revealing')
    expect(screen.queryByText('Interrupted early')).not.toBeInTheDocument()
    expect(speech.transcribe).not.toHaveBeenCalled()
    advance(1000)
    expect(drill()).toHaveAttribute('data-phase', 'revealing')
  })

  it('keeps Esc working during a retried transcription', async () => {
    const speech = speechPort({ handler: async () => { throw new Error('provider offline') } })
    const audio = audioPort()
    await mount({ speech, audio })
    await reachWaiting()
    await hold()
    expect(drill()).toHaveAttribute('data-phase', 'editing')

    const pending = deferred<Transcript>()
    speech.transcribe.mockImplementation((request: TranscriptionRequest, signal: AbortSignal) => {
      speech.requests.push(request)
      speech.signals.push(signal)
      return pending.promise
    })
    fireEvent.click(screen.getByTestId('gd-retry-transcription'))
    await flush()

    expect(drill()).toHaveAttribute('data-phase', 'transcribing')
    expect(document.activeElement).toBe(drill())
    fireEvent.keyDown(drill(), { key: 'Escape' })
    await flush()

    expect(drill()).toHaveAttribute('data-phase', 'editing')
    expect(speech.signals[1]?.aborted).toBe(true)
  })

  it('honors the speech provider preference served by the plugin settings', async () => {
    const speech = speechPort({
      catalog: catalogOf('ready', [
        providerView(PROVIDER, 'SenseVoice Small', 'ready'),
        providerView(SECOND_PROVIDER, 'Cloud ASR', 'ready'),
      ]),
    })
    const audio = audioPort()
    await mount({ speech, audio, preferences: { defaultWpm: 150, speechProviderId: SECOND_PROVIDER } })
    await reachWaiting()
    await flush()

    expect(screen.getByLabelText('Speech provider')).toHaveValue(SECOND_PROVIDER)
    expect(speech.configure).not.toHaveBeenCalled()
    await hold()
    expect(speech.requests[0]?.providerId).toBe(SECOND_PROVIDER)
  })

  it('survives a rejected preparation cancel without an unhandled rejection', async () => {
    const speech = speechPort({ catalog: catalogOf('downloading') })
    speech.cancelPreparation.mockRejectedValue(new Error('cancel refused'))
    const audio = audioPort()
    await mount({ speech, audio, fakeTimers: false })

    fireEvent.click(screen.getByTestId('gd-voice-cancel'))
    await waitFor(() => {
      expect(screen.getByTestId('gd-voice-status')).toHaveTextContent('DSH voice input is unavailable')
    })
    expect(speech.cancelPreparation).toHaveBeenCalledWith(PROVIDER)
  })

  it('honors the host recording-duration cap', async () => {
    const speech = speechPort({ catalog: catalogOf('ready', undefined, 5) })
    const audio = audioPort()
    await mount({ speech, audio })
    await reachWaiting()

    fireEvent.keyDown(drill(), { key: ' ' })
    await flush()
    advance(400)
    await flush()
    advance(5000)
    await flush()

    expect(drill()).toHaveAttribute('data-phase', 'editing')
    expect(timer()).toHaveTextContent('00:05.0')
    expect(speech.requests).toHaveLength(1)
  })

  it('aborts an in-flight transcription when the window loses focus', async () => {
    const pending = deferred<Transcript>()
    const speech = speechPort({ handler: () => pending.promise })
    const audio = audioPort()
    await mount({ speech, audio })
    await reachWaiting()
    await hold()
    expect(drill()).toHaveAttribute('data-phase', 'transcribing')
    expect(timer()).toHaveTextContent('00:01.0')

    act(() => { window.dispatchEvent(new Event('blur')) })
    await flush()

    expect(drill()).toHaveAttribute('data-phase', 'editing')
    expect(speech.signals[0]?.aborted).toBe(true)
    expect(screen.getByTestId('gd-retry-transcription')).toBeInTheDocument()
    expect(timer()).toHaveTextContent('00:01.0')
  })

  it('auto-stops a voice turn at 120 seconds', async () => {
    const speech = speechPort()
    const audio = audioPort()
    await mount({ speech, audio })
    await reachWaiting()

    fireEvent.keyDown(drill(), { key: ' ' })
    await flush()
    advance(400)
    await flush()
    advance(120_000)
    await flush()

    expect(drill()).toHaveAttribute('data-phase', 'editing')
    expect(timer()).toHaveTextContent('02:00.0')
    fireEvent.keyUp(drill(), { key: ' ' })
    await flush()
    expect(speech.requests).toHaveLength(1)
    expect(speech.requests[0]?.audioBase64).toBeDefined()
  })

  it('uses the provider picked in the top bar for transcription', async () => {
    const speech = speechPort({
      catalog: catalogOf('ready', [
        providerView(PROVIDER, 'SenseVoice Small', 'ready'),
        providerView(SECOND_PROVIDER, 'Cloud ASR', 'ready'),
      ]),
    })
    const audio = audioPort()
    await mount({ speech, audio })
    await reachWaiting()

    fireEvent.change(screen.getByLabelText('Speech provider'), { target: { value: SECOND_PROVIDER } })
    await hold()

    expect(speech.configure).toHaveBeenCalledWith({ providerId: SECOND_PROVIDER })
    expect(speech.requests[0]?.providerId).toBe(SECOND_PROVIDER)
  })

  it('submits an edited transcript with Enter from the focused box', async () => {
    const onSubmitAttempt = vi.fn()
    const speech = speechPort()
    const audio = audioPort()
    await mount({ speech, audio, onSubmitAttempt })
    await reachWaiting()
    await hold()

    const box = screen.getByTestId('gd-transcript')
    act(() => { box.focus() })
    fireEvent.change(box, { target: { value: 'A transcribed answer. With a fix.' } })
    expect(fireEvent.keyDown(box, { key: 'Enter', shiftKey: true })).toBe(true)
    fireEvent.keyDown(box, { key: 'Escape' })
    expect(document.activeElement).toBe(drill())
    act(() => { box.focus() })
    fireEvent.keyDown(box, { key: 'Enter' })
    await flush()

    expect(onSubmitAttempt).toHaveBeenCalledWith(expect.objectContaining({
      inputMode: 'voice',
      rawTranscript: 'A transcribed answer.',
      editedTranscript: 'A transcribed answer. With a fix.',
      speakingTimeMs: 1000,
    }))
  })
})

describe('browser audio helpers', () => {
  it('encodes 16 kHz mono PCM16 WAV with a canonical header', () => {
    const wav = encodeWave(new Float32Array([0, 0.5, -0.5]))
    const view = new DataView(wav.buffer)
    expect(wav.byteLength).toBe(44 + 3 * 2)
    expect(String.fromCharCode(...wav.subarray(0, 4))).toBe('RIFF')
    expect(String.fromCharCode(...wav.subarray(8, 12))).toBe('WAVE')
    expect(view.getUint16(22, true)).toBe(1)
    expect(view.getUint32(24, true)).toBe(16_000)
    expect(view.getUint16(34, true)).toBe(16)
    expect(view.getInt16(44, true)).toBe(0)
  })

  it('quantizes microphone RMS into waveform bands', () => {
    expect(waveLevelOf(0)).toBe(0)
    expect(waveLevelOf(0.64)).toBe(8)
    expect(waveLevelOf(1)).toBe(8)
  })

  it('closes the AudioContext when the recorder cannot start', async () => {
    const close = vi.fn(async () => undefined)
    const track = { stop: vi.fn() }
    const originalDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices')
    const originalRecorder = (globalThis as { MediaRecorder?: unknown }).MediaRecorder
    const originalAudioContext = (globalThis as { AudioContext?: unknown }).AudioContext
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: async () => ({ getTracks: () => [track] }) },
    })
    class StubAudioContext {
      createAnalyser(): { fftSize: number } { return { fftSize: 0 } }
      createMediaStreamSource(): { connect: () => void } { return { connect: () => undefined } }
      close = close
    }
    ;(globalThis as { AudioContext?: unknown }).AudioContext = StubAudioContext

    const startWith = async (Recorder: unknown): Promise<void> => {
      ;(globalThis as { MediaRecorder?: unknown }).MediaRecorder = Recorder
      close.mockClear()
      track.stop.mockClear()
      await expect(createBrowserAudioCapture().start()).rejects.toBeInstanceOf(AudioCaptureError)
      expect(track.stop).toHaveBeenCalledTimes(1)
      expect(close).toHaveBeenCalledTimes(1)
    }
    try {
      class RejectingConstructor {
        constructor() { throw new Error('recorder unavailable') }
      }
      class RejectingStart {
        ondataavailable: unknown
        start(): void { throw new Error('recorder refused') }
      }
      await startWith(RejectingConstructor)
      await startWith(RejectingStart)
    } finally {
      if (originalDevices === undefined) delete (navigator as { mediaDevices?: unknown }).mediaDevices
      else Object.defineProperty(navigator, 'mediaDevices', originalDevices)
      ;(globalThis as { MediaRecorder?: unknown }).MediaRecorder = originalRecorder
      ;(globalThis as { AudioContext?: unknown }).AudioContext = originalAudioContext
    }
  })
})
