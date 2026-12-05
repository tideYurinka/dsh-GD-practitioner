// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ScenarioDrillView } from '../src/client/ScenarioDrillView.js'
import type { DrillTranslate, GdPracticePort, RemoteResultLike } from '../src/client/remote-port.js'
import type { SpeechCatalogLike, SpeechPort } from '../src/client/speech/speech-port.js'
import type { VoiceAudioPort } from '../src/client/voice/capture.js'
import { loadDecks } from '../src/host/deck-loader.js'
import type {
  AttemptDetail,
  DeckCatalog,
  DrillAttempt,
  DrillSubmissionInput,
  FollowUpStreamEvent,
  ScenarioDetail,
} from '../src/shared/contract.js'
import en from '../locale/en.json'
import zh from '../locale/zh.json'
import { createFixtureWorkspace, createNodeDeckFs, type FixtureWorkspace } from './support/fixture-decks.js'
import { createFakeAudio, createFakeSpeech, VOICE_CATALOG } from './support/voice-ports.js'

/** Translate through the real dictionaries so a missing key fails the assertion. */
function translator(locale: 'en' | 'zh'): DrillTranslate {
  const dictionary: Record<string, string> = locale === 'en' ? en.messages : zh.messages
  return (key, params) => {
    const template = dictionary[key] ?? key
    return template.replace(/\{(\w+)\}/gu, (match, name: string) => String(params?.[name] ?? match))
  }
}

const ok = <T,>(value: T): Promise<RemoteResultLike<T>> => Promise.resolve({ ok: true, value })

/** The attempt record the fake Host hands back once a turn has been stored. */
function storedAttempt(deckId: string, submission: DrillSubmissionInput, parentSessionId?: string): DrillAttempt {
  return {
    id: 'voice-attempt',
    deckId,
    scenarioId: submission.scenarioId,
    ...parentSessionId === undefined ? {} : { parentSessionId },
    scenarioSnapshot: {
      title: '',
      stage: '',
      latestTurnSpeaker: '',
      latestTurnText: '',
      latestTurnRevealedText: submission.latestTurnRevealedText,
      interruptedEarly: submission.interruptedEarly,
    },
    status: 'submitting',
    createdAt: '2026-01-01T00:00:00.000Z',
    lastActiveAt: '2026-01-01T00:00:00.000Z',
    comprehensionTimeMs: submission.comprehensionTimeMs,
    waitTimeMs: submission.waitTimeMs,
    speakingTimeMs: submission.speakingTimeMs,
    inputMode: submission.inputMode,
    rawTranscript: submission.rawTranscript,
    editedTranscript: submission.editedTranscript,
    sessionId: 'coach-session',
    followUpCount: 0,
  }
}

/** Port that records every turn the view persists, so the voice payload stays inspectable. */
interface VoiceFixturePort extends GdPracticePort {
  submissions: Array<{ deckId: string; submission: DrillSubmissionInput; parentSessionId: string | undefined }>
}

function fixturePort(
  catalog: DeckCatalog,
  details: Map<string, ScenarioDetail>,
  configured: string | null,
): VoiceFixturePort {
  const port: VoiceFixturePort = {
    submissions: [],
    listDecks: () => ok(catalog),
    reloadDecks: () => ok(catalog),
    getScenarioDetail: (deckId, scenarioId) => ok(details.get(`${deckId}/${scenarioId}`) ?? null),
    getPreferences: () => ok({ speechProviderId: configured, defaultWpm: 150 }),
    submitDrillAttempt: (deckId, submission, parentSessionId) => {
      port.submissions.push({ deckId, submission, parentSessionId })
      return ok(storedAttempt(deckId, submission, parentSessionId))
    },
    retryDrillAttempt: () => new Promise<RemoteResultLike<DrillAttempt>>(() => {}),
    followAttemptStream: () => (async function* empty() { /* no review in the voice tests */ })(),
    listAttempts: () => ok([]),
    deleteDrillAttempt: () => ok(false),
    followStore: () => (async function* empty() { /* no history stream in the voice tests */ })(),
    getAttemptDetail: (attemptId): Promise<RemoteResultLike<AttemptDetail | null>> =>
      ok({ attempt: { ...storedAttempt('sample-deck', {} as DrillSubmissionInput), id: attemptId }, followUps: [] }),
    sendFollowUp: (): AsyncIterable<FollowUpStreamEvent> =>
      (async function* empty() { /* no follow-up in the voice tests */ })(),
    releaseAttemptHandle: () => ok(undefined),
    updateAttemptNote: (attemptId, note) => ok({
      ...storedAttempt('sample-deck', {} as DrillSubmissionInput),
      id: attemptId,
      userNote: note,
    }),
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

/** Let the deck port promises, readiness probes, and their effects settle. */
async function flush(): Promise<void> {
  for (let turn = 0; turn < 6; turn += 1) await act(async () => { await Promise.resolve() })
}

interface RenderVoiceOptions {
  speech?: SpeechPort
  audio?: VoiceAudioPort
  locale?: 'en' | 'zh'
  /** Plugin row's `speechProviderId`, relayed by the Host. */
  configuredProviderId?: string
}

/** Render the full view with the injected voice ports. */
async function renderVoice(options: RenderVoiceOptions = {}): Promise<VoiceFixturePort> {
  const port = fixturePort(catalog, details, options.configuredProviderId ?? null)
  render(
    <ScenarioDrillView
      t={translator(options.locale ?? 'en')}
      port={port}
      speech={options.speech}
      audio={options.audio}
    />,
  )
  await flush()
  return port
}

/** Report the voice status strip's machine-readable kind and mode. */
function status(): { kind: string | null; mode: string | null; text: string } {
  const strip = screen.getByTestId('gd-voice-status')
  return {
    kind: strip.getAttribute('data-kind'),
    mode: strip.getAttribute('data-mode'),
    text: strip.textContent ?? '',
  }
}

/** Finish comprehension and skip the reveal so the drill reaches `waiting`. */
function skipToWaiting(): void {
  fireEvent.click(screen.getByTestId('gd-primary'))
  fireEvent.click(screen.getByTestId('gd-skip-reveal'))
}

/** The drilled scenario's phase, as the workspace advertises it. */
function phase(): string | null {
  return screen.getByTestId('gd-drill').getAttribute('data-phase')
}

describe('Scenario Drill voice preflight', () => {
  it('probes speech readiness on mount and lists every registered provider', async () => {
    const speech = createFakeSpeech()
    const audio = createFakeAudio()
    await renderVoice({ speech: speech.port, audio: audio.port })

    expect(status()).toMatchObject({ kind: 'ready', mode: 'voice' })
    expect(status().text).toContain('Voice ready')

    const providers = screen.getByRole('combobox', { name: 'Speech provider' }) as HTMLSelectElement
    expect([...providers.options].map(option => option.textContent)).toEqual([
      'SenseVoiceSmall (INT8)',
      'Cloud Whisper',
    ])
    expect(providers.value).toBe('sensevoice-local')
  })

  it('degrades to pure keyboard mode when this window has no speech Remote', async () => {
    await renderVoice()
    await flush()

    expect(status()).toMatchObject({ kind: 'no-speech', mode: 'keyboard' })
    expect(screen.queryByRole('combobox', { name: 'Speech provider' })).toBeNull()

    skipToWaiting()
    fireEvent.keyDown(screen.getByTestId('gd-drill'), { key: ' ' })
    expect(phase()).toBe('speaking')
    expect(screen.getByTestId('gd-response')).toBeDefined()
  })

  it('degrades to keyboard mode when the microphone is denied', async () => {
    const audio = createFakeAudio({ mic: 'denied' })
    await renderVoice({ speech: createFakeSpeech().port, audio: audio.port })

    expect(status()).toMatchObject({ kind: 'mic-denied', mode: 'keyboard' })
    expect(status().text).toContain('blocked')

    skipToWaiting()
    fireEvent.keyDown(screen.getByTestId('gd-drill'), { key: ' ' })
    expect(screen.getByTestId('gd-response')).toBeDefined()
  })

  it('offers one-click microphone authorization without claiming voice is blocked', async () => {
    const audio = createFakeAudio({ mic: 'prompt' })
    await renderVoice({ speech: createFakeSpeech().port, audio: audio.port })

    // A prompt is not an authorized microphone: the drill types until it is allowed.
    expect(status()).toMatchObject({ kind: 'mic-prompt', mode: 'keyboard' })
    expect(screen.getByRole('button', { name: 'Allow microphone' })).toBeDefined()

    fireEvent.click(screen.getByRole('button', { name: 'Allow microphone' }))
    await flush()

    expect(audio.requestCalls).toBe(1)
    expect(status()).toMatchObject({ kind: 'ready', mode: 'voice' })
  })

  it('guides model preparation and follows readiness until the provider is usable', async () => {
    const unprepared: SpeechCatalogLike = {
      ...VOICE_CATALOG,
      providers: [
        { ...VOICE_CATALOG.providers[0]!, preparation: { phase: 'unprepared' } },
      ],
    }
    const speech = createFakeSpeech({ catalog: unprepared })
    await renderVoice({ speech: speech.port, audio: createFakeAudio().port })

    expect(status()).toMatchObject({ kind: 'provider-unready', mode: 'keyboard' })
    fireEvent.click(screen.getByRole('button', { name: 'Prepare model' }))
    await flush()
    expect(speech.calls.prepare).toEqual(['sensevoice-local'])

    speech.setCatalog({
      ...VOICE_CATALOG,
      providers: [{ ...VOICE_CATALOG.providers[0]!, preparation: { phase: 'ready' } }],
    })
    await flush()
    expect(status()).toMatchObject({ kind: 'ready', mode: 'voice' })
  })

  it('lets the reader fall back to keyboard mode and back to voice at will', async () => {
    await renderVoice({ speech: createFakeSpeech().port, audio: createFakeAudio().port })

    fireEvent.click(screen.getByRole('button', { name: 'Keyboard only' }))
    expect(status()).toMatchObject({ kind: 'ready', mode: 'keyboard' })

    skipToWaiting()
    fireEvent.keyDown(screen.getByTestId('gd-drill'), { key: ' ' })
    expect(screen.getByTestId('gd-response')).toBeDefined()

    fireEvent.click(screen.getByRole('button', { name: 'Use voice' }))
    expect(status()).toMatchObject({ kind: 'ready', mode: 'voice' })
  })

  it('selects another registered provider and remembers it for transcription', async () => {
    const speech = createFakeSpeech()
    await renderVoice({ speech: speech.port, audio: createFakeAudio().port })

    fireEvent.change(screen.getByRole('combobox', { name: 'Speech provider' }), {
      target: { value: 'cloud-whisper' },
    })
    await flush()
    expect(speech.calls.configure).toEqual([{ providerId: 'cloud-whisper' }])
  })
})

/** Advance the drill clock in 100 ms steps, as the timer effects schedule. */
function advance(ms: number): void {
  for (let elapsed = 0; elapsed < ms; elapsed += 100) act(() => { vi.advanceTimersByTime(100) })
}

/** The big monospace timer text. */
function timerText(): string {
  return screen.getByTestId('gd-timer').textContent ?? ''
}

/** Boot one voice drill at `waiting` with a held Space release ready. */
async function reachWaiting(options: RenderVoiceOptions = {}): Promise<VoiceFixturePort> {
  const port = await renderVoice(options)
  skipToWaiting()
  return port
}

describe('Scenario Drill push-to-talk', () => {
  beforeEach(() => {
    window.localStorage.clear()
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('records while Space is held, then transcribes the release with the deck language', async () => {
    const speech = createFakeSpeech()
    const audio = createFakeAudio()
    await reachWaiting({ speech: speech.port, audio: audio.port })
    const drill = screen.getByTestId('gd-drill')
    advance(1_000)
    expect(timerText()).toBe('1.0s')

    fireEvent.keyDown(drill, { key: ' ' })
    expect(phase()).toBe('speaking')
    expect(audio.captures).toHaveLength(1)
    expect(audio.captures[0]?.starts).toBe(1)
    expect(screen.getByTestId('gd-waveform')).toBeDefined()

    advance(2_000)
    fireEvent.keyUp(drill, { key: ' ' })
    await flush()

    expect(phase()).toBe('transcribing')
    expect(audio.captures[0]?.stops).toBe(1)
    expect(speech.calls.transcribe).toHaveLength(1)
    const call = speech.calls.transcribe[0]!
    expect(call.request.language).toBe('en')
    expect(call.request.providerId).toBe('sensevoice-local')
    expect(atob(call.request.audioBase64)).toBe(String.fromCharCode(1, 2, 3, 4))

    // Recognition latency never becomes speaking time.
    advance(5_000)
    expect(timerText()).toBe('2.0s')

    await speech.succeed('Let us shift to the suburban routes.')
    await flush()

    expect(phase()).toBe('editing')
    const box = screen.getByTestId('gd-response') as HTMLTextAreaElement
    expect(box.value).toBe('Let us shift to the suburban routes.')
    // The transcript does not steal focus: one Space press must submit.
    expect(document.activeElement).toBe(drill)
  })

  it('submits the reviewed transcript with one Space press and keeps the frozen timers', async () => {
    const speech = createFakeSpeech()
    const port = await reachWaiting({ speech: speech.port, audio: createFakeAudio().port })
    const drill = screen.getByTestId('gd-drill')
    advance(1_000)

    fireEvent.keyDown(drill, { key: ' ' })
    advance(2_000)
    fireEvent.keyUp(drill, { key: ' ' })
    await flush()
    await speech.succeed('A hybrid rollout by substation headroom.')
    await flush()
    expect(phase()).toBe('editing')

    fireEvent.keyDown(drill, { key: ' ' })

    expect(port.submissions).toHaveLength(1)
    expect(port.submissions[0]?.submission).toMatchObject({
      scenarioId: 'sc-01-opening-summary',
      editedTranscript: 'A hybrid rollout by substation headroom.',
      rawTranscript: 'A hybrid rollout by substation headroom.',
      waitTimeMs: 1_000,
      speakingTimeMs: 2_000,
      inputMode: 'voice',
    })
    expect(phase()).toBe('evaluating')
  })

  it('records with the primary button when held, and finishes outside it', async () => {
    const speech = createFakeSpeech()
    const audio = createFakeAudio()
    await reachWaiting({ speech: speech.port, audio: audio.port })
    const primary = screen.getByTestId('gd-primary')

    fireEvent.pointerDown(primary)
    expect(phase()).toBe('speaking')
    expect(audio.captures).toHaveLength(1)
    expect(screen.getByTestId('gd-waveform')).toBeDefined()

    advance(1_000)
    // Releasing away from the button still ends the recording.
    fireEvent.pointerUp(window)
    await flush()

    expect(phase()).toBe('transcribing')
    expect(audio.captures[0]?.stops).toBe(1)
    expect(speech.calls.transcribe).toHaveLength(1)
    expect(speech.calls.transcribe[0]?.request.language).toBe('en')
  })

  it('shows a hint and never sends audio when the press was shorter than 400 ms', async () => {
    const speech = createFakeSpeech()
    const audio = createFakeAudio()
    await reachWaiting({ speech: speech.port, audio: audio.port })
    const drill = screen.getByTestId('gd-drill')
    advance(1_000)

    fireEvent.keyDown(drill, { key: ' ' })
    advance(300)
    fireEvent.keyUp(drill, { key: ' ' })
    await flush()

    expect(phase()).toBe('waiting')
    expect(speech.calls.transcribe).toHaveLength(0)
    expect(audio.captures[0]?.disposals).toBe(1)
    expect(screen.getByTestId('gd-notice').textContent).toBe('Hold Space a little longer to speak')

    // The wait clock resumes from where it stopped instead of restarting at zero.
    advance(700)
    expect(timerText()).toBe('2.0s')
  })

  it('edits through the transcript box with Enter, Shift+Enter, and Esc', async () => {
    const speech = createFakeSpeech()
    const port = await reachWaiting({ speech: speech.port, audio: createFakeAudio().port })
    const drill = screen.getByTestId('gd-drill')

    fireEvent.keyDown(drill, { key: ' ' })
    advance(1_000)
    fireEvent.keyUp(drill, { key: ' ' })
    await flush()
    await speech.succeed('Original transcript.')
    await flush()

    const box = screen.getByTestId('gd-response') as HTMLTextAreaElement
    box.focus()
    fireEvent.change(box, { target: { value: 'Edited answer.' } })

    expect(fireEvent.keyDown(box, { key: 'Enter', shiftKey: true })).toBe(true)
    expect(port.submissions).toHaveLength(0)

    fireEvent.keyDown(box, { key: 'Escape' })
    expect(document.activeElement).toBe(drill)
    expect(port.submissions).toHaveLength(0)

    box.focus()
    expect(fireEvent.keyDown(box, { key: 'Enter' })).toBe(false)
    expect(port.submissions).toHaveLength(1)
    expect(port.submissions[0]?.submission).toMatchObject({
      editedTranscript: 'Edited answer.',
      rawTranscript: 'Original transcript.',
      inputMode: 'voice',
    })
  })

  it('keeps the recorded WAV and timers after a failed transcription and retries it', async () => {
    const speech = createFakeSpeech()
    await reachWaiting({ speech: speech.port, audio: createFakeAudio().port })
    const drill = screen.getByTestId('gd-drill')
    advance(1_000)

    fireEvent.keyDown(drill, { key: ' ' })
    advance(2_000)
    fireEvent.keyUp(drill, { key: ' ' })
    await flush()
    const firstAudio = speech.calls.transcribe[0]?.request.audioBase64

    await speech.fail('recognizer crashed')
    await flush()

    expect(phase()).toBe('editing')
    expect(screen.getByTestId('gd-transcript-error').textContent).toContain('recognizer crashed')
    expect(timerText()).toBe('2.0s')
    expect(atob(firstAudio ?? '')).toBe(String.fromCharCode(1, 2, 3, 4))

    fireEvent.click(screen.getByRole('button', { name: 'Retry transcription' }))
    await flush()

    expect(phase()).toBe('transcribing')
    expect(speech.calls.transcribe).toHaveLength(2)
    expect(speech.calls.transcribe[1]?.request.audioBase64).toBe(firstAudio)

    await speech.succeed('Second attempt is fine.')
    await flush()
    expect(phase()).toBe('editing')
    expect((screen.getByTestId('gd-response') as HTMLTextAreaElement).value).toBe('Second attempt is fine.')
  })

  it('treats an empty transcript as a retryable result, not a submission', async () => {
    const speech = createFakeSpeech()
    const port = await reachWaiting({ speech: speech.port, audio: createFakeAudio().port })
    const drill = screen.getByTestId('gd-drill')

    fireEvent.keyDown(drill, { key: ' ' })
    advance(1_000)
    fireEvent.keyUp(drill, { key: ' ' })
    await flush()
    await speech.succeed('   ')
    await flush()

    expect(phase()).toBe('editing')
    expect(screen.getByTestId('gd-transcript-error').textContent).toContain('Nothing was recognized')
    expect(screen.getByRole('button', { name: 'Retry transcription' })).toBeDefined()
    expect(port.submissions).toHaveLength(0)
  })

  it('surfaces a rejected transcription instead of stranding the drill', async () => {
    const speech = createFakeSpeech()
    await reachWaiting({ speech: speech.port, audio: createFakeAudio().port })
    const drill = screen.getByTestId('gd-drill')

    fireEvent.keyDown(drill, { key: ' ' })
    advance(1_000)
    fireEvent.keyUp(drill, { key: ' ' })
    await flush()

    await speech.reject('carrier lost')
    await flush()

    expect(phase()).toBe('editing')
    expect(screen.getByTestId('gd-transcript-error').textContent).toContain('carrier lost')
    expect(screen.getByRole('button', { name: 'Retry transcription' })).toBeDefined()
  })

  it('cancels an in-flight transcription with Esc and keeps the recording for a retry', async () => {
    const speech = createFakeSpeech()
    await reachWaiting({ speech: speech.port, audio: createFakeAudio().port })
    const drill = screen.getByTestId('gd-drill')

    fireEvent.keyDown(drill, { key: ' ' })
    advance(1_000)
    fireEvent.keyUp(drill, { key: ' ' })
    await flush()
    expect(phase()).toBe('transcribing')

    fireEvent.keyDown(drill, { key: 'Escape' })
    await flush()

    expect(phase()).toBe('editing')
    expect(speech.calls.transcribe[0]?.signal.aborted).toBe(true)
    expect(screen.queryByTestId('gd-transcript-error')).toBeNull()
    expect(screen.getByRole('button', { name: 'Retry transcription' })).toBeDefined()
  })
})

describe('Scenario Drill voice cleanup and provider routing', () => {
  beforeEach(() => {
    window.localStorage.clear()
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
  })

  /** Hold Space long enough to be a take, then release it. */
  async function speakFor(drill: HTMLElement, ms: number): Promise<void> {
    fireEvent.keyDown(drill, { key: ' ' })
    advance(ms)
    fireEvent.keyUp(drill, { key: ' ' })
    await flush()
  }

  it('stops every microphone track when the window loses focus while holding to speak', async () => {
    const speech = createFakeSpeech()
    const audio = createFakeAudio()
    await reachWaiting({ speech: speech.port, audio: audio.port })
    const drill = screen.getByTestId('gd-drill')

    fireEvent.keyDown(drill, { key: ' ' })
    advance(1_000)
    expect(audio.captures[0]?.running).toBe(true)

    fireEvent(window, new Event('blur'))
    await flush()

    expect(audio.captures[0]?.running).toBe(false)
    expect(audio.captures[0]?.disposals).toBe(1)
    expect(phase()).toBe('waiting')
    expect(speech.calls.transcribe).toHaveLength(0)
  })

  it('aborts an in-flight transcription and keeps the recording when the page is hidden', async () => {
    const speech = createFakeSpeech()
    await reachWaiting({ speech: speech.port, audio: createFakeAudio().port })
    const drill = screen.getByTestId('gd-drill')

    await speakFor(drill, 1_000)
    expect(phase()).toBe('transcribing')

    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
    fireEvent(document, new Event('visibilitychange'))
    await flush()

    expect(phase()).toBe('editing')
    expect(speech.calls.transcribe[0]?.signal.aborted).toBe(true)
    expect(screen.getByRole('button', { name: 'Retry transcription' })).toBeDefined()
  })

  it('releases the microphone and the request when the view unmounts mid-recording', async () => {
    const speech = createFakeSpeech()
    const audio = createFakeAudio()
    await reachWaiting({ speech: speech.port, audio: audio.port })
    const drill = screen.getByTestId('gd-drill')

    fireEvent.keyDown(drill, { key: ' ' })
    advance(1_000)
    const capture = audio.captures[0]
    expect(capture?.running).toBe(true)

    cleanup()
    await flush()

    expect(capture?.running).toBe(false)
    expect(capture?.disposals).toBe(1)
    expect(speech.calls.transcribe).toHaveLength(0)
  })

  it('aborts an in-flight transcription when the view unmounts', async () => {
    const speech = createFakeSpeech()
    await reachWaiting({ speech: speech.port, audio: createFakeAudio().port })
    const drill = screen.getByTestId('gd-drill')

    await speakFor(drill, 1_000)
    expect(phase()).toBe('transcribing')

    cleanup()
    await flush()

    expect(speech.calls.transcribe[0]?.signal.aborted).toBe(true)
  })

  it('auto-stops the take at the speaking limit and transcribes instead of submitting', async () => {
    const speech = createFakeSpeech()
    const port = await reachWaiting({ speech: speech.port, audio: createFakeAudio().port })
    const drill = screen.getByTestId('gd-drill')

    fireEvent.keyDown(drill, { key: ' ' })
    advance(120_000)
    await flush()

    expect(phase()).toBe('transcribing')
    expect(timerText()).toBe('120.0s')
    expect(speech.calls.transcribe).toHaveLength(1)
    expect(port.submissions).toHaveLength(0)
  })

  it('honors the plugin row speech provider while the catalog default stays untouched', async () => {
    const speech = createFakeSpeech()
    await reachWaiting({
      speech: speech.port,
      audio: createFakeAudio().port,
      configuredProviderId: 'cloud-whisper',
    })

    expect((screen.getByRole('combobox', { name: 'Speech provider' }) as HTMLSelectElement).value)
      .toBe('cloud-whisper')
    expect(speech.calls.configure).toEqual([])

    await speakFor(screen.getByTestId('gd-drill'), 1_000)
    expect(speech.calls.transcribe[0]?.request.providerId).toBe('cloud-whisper')
  })

  it('uses the provider picked in the top bar for the next take', async () => {
    const speech = createFakeSpeech()
    await reachWaiting({ speech: speech.port, audio: createFakeAudio().port })

    fireEvent.change(screen.getByRole('combobox', { name: 'Speech provider' }), {
      target: { value: 'cloud-whisper' },
    })
    await flush()

    await speakFor(screen.getByTestId('gd-drill'), 1_000)
    expect(speech.calls.transcribe[0]?.request.providerId).toBe('cloud-whisper')
  })

  it('returns to waiting without sending audio when the device disappears mid-take', async () => {
    const speech = createFakeSpeech()
    const audio = createFakeAudio()
    await reachWaiting({ speech: speech.port, audio: audio.port })
    const drill = screen.getByTestId('gd-drill')

    fireEvent.keyDown(drill, { key: ' ' })
    advance(1_000)
    audio.captures[0]?.dropDevice()
    await flush()

    expect(phase()).toBe('waiting')
    expect(speech.calls.transcribe).toHaveLength(0)
    // The device loss does not throw the reader out of voice mode.
    expect(status().mode).toBe('voice')
  })

  it('degrades to the keyboard when the microphone is refused at press time', async () => {
    const speech = createFakeSpeech()
    const audio = createFakeAudio()
    await reachWaiting({ speech: speech.port, audio: audio.port })
    audio.captures.length = 0
    // The next capture the drill creates will fail exactly like a denied device.
    const original = audio.port.createCapture
    audio.port.createCapture = () => {
      const capture = original()
      capture.start = async () => { throw new Error('permission') }
      return capture
    }

    fireEvent.keyDown(screen.getByTestId('gd-drill'), { key: ' ' })
    await flush()

    expect(phase()).toBe('waiting')
    expect(status().mode).toBe('keyboard')
    expect(status().kind).toBe('mic-denied')
    expect(speech.calls.transcribe).toHaveLength(0)
  })
})

describe('Scenario Drill voice editing escapes and interruptions', () => {
  beforeEach(() => {
    window.localStorage.clear()
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('jumps into a revealing turn with a held Space and records the take', async () => {
    const speech = createFakeSpeech()
    const audio = createFakeAudio()
    await renderVoice({ speech: speech.port, audio: audio.port })
    const drill = screen.getByTestId('gd-drill')

    fireEvent.click(screen.getByTestId('gd-primary'))
    expect(phase()).toBe('revealing')

    // Inside the 300 ms debounce nothing starts, and no microphone is opened.
    fireEvent.keyDown(drill, { key: ' ' })
    expect(audio.captures).toHaveLength(0)
    expect(screen.getByTestId('gd-notice').textContent).toBe('Too early to jump in')
    fireEvent.keyUp(drill, { key: ' ' })

    advance(400)
    fireEvent.keyDown(drill, { key: ' ' })
    expect(phase()).toBe('speaking')
    expect(audio.captures).toHaveLength(1)
    expect(screen.getByTestId('gd-interrupted')).toBeDefined()

    advance(1_000)
    fireEvent.keyUp(drill, { key: ' ' })
    await flush()
    expect(phase()).toBe('transcribing')
  })

  it('re-records from the editing screen and returns to a live wait timer', async () => {
    const speech = createFakeSpeech()
    await reachWaiting({ speech: speech.port, audio: createFakeAudio().port })
    const drill = screen.getByTestId('gd-drill')
    advance(1_000)

    fireEvent.keyDown(drill, { key: ' ' })
    advance(2_000)
    fireEvent.keyUp(drill, { key: ' ' })
    await flush()
    await speech.succeed('First take.')
    await flush()
    expect(phase()).toBe('editing')

    fireEvent.click(screen.getByRole('button', { name: 'Re-record' }))

    expect(phase()).toBe('waiting')
    expect(timerText()).toBe('1.0s')
    expect(screen.queryByTestId('gd-response')).toBeNull()

    advance(1_000)
    expect(timerText()).toBe('2.0s')
  })

  it('discards the retained recording and lets the reader type a fresh answer', async () => {
    const speech = createFakeSpeech()
    const port = await reachWaiting({ speech: speech.port, audio: createFakeAudio().port })
    const drill = screen.getByTestId('gd-drill')

    fireEvent.keyDown(drill, { key: ' ' })
    advance(1_000)
    fireEvent.keyUp(drill, { key: ' ' })
    await flush()
    await speech.succeed('Spoken answer.')
    await flush()

    fireEvent.click(screen.getByRole('button', { name: 'Discard recording' }))

    const box = screen.getByTestId('gd-response') as HTMLTextAreaElement
    expect(box.value).toBe('')
    expect(screen.queryByRole('button', { name: 'Retry transcription' })).toBeNull()
    expect(phase()).toBe('editing')

    box.focus()
    fireEvent.change(box, { target: { value: 'Typed answer.' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(port.submissions[0]?.submission).toMatchObject({
      editedTranscript: 'Typed answer.',
      rawTranscript: '',
      inputMode: 'voice',
    })
  })

  it('keeps manual typing available after a failed transcription', async () => {
    const speech = createFakeSpeech()
    const port = await reachWaiting({ speech: speech.port, audio: createFakeAudio().port })
    const drill = screen.getByTestId('gd-drill')

    fireEvent.keyDown(drill, { key: ' ' })
    advance(1_000)
    fireEvent.keyUp(drill, { key: ' ' })
    await flush()
    await speech.fail('recognizer crashed')
    await flush()

    const box = screen.getByTestId('gd-response') as HTMLTextAreaElement
    box.focus()
    fireEvent.change(box, { target: { value: 'Typed anyway.' } })
    fireEvent.keyDown(box, { key: 'Enter' })

    expect(port.submissions[0]?.submission).toMatchObject({
      editedTranscript: 'Typed anyway.',
      speakingTimeMs: 1_000,
      inputMode: 'voice',
    })
    expect(phase()).toBe('evaluating')
  })
})
