/**
 * Stub speech and audio ports for the Client seam. They expose only what the
 * view consumes: a catalog, a transcription queue, and one fake capture per
 * take, so every voice assertion runs without hardware or a real Host.
 */
import type { RemoteResultLike } from '../../src/client/remote-port.js'
import type {
  SpeechCatalogLike,
  SpeechPort,
  SpeechTranscriptLike,
  TranscriptionRequestLike,
} from '../../src/client/speech/speech-port.js'
import type {
  CaptureFailure,
  MicrophoneState,
  VoiceAudioPort,
  VoiceCapture,
} from '../../src/client/voice/capture.js'

/** Both registered providers the drill may target. */
export const VOICE_CATALOG: SpeechCatalogLike = {
  providers: [
    { id: 'sensevoice-local', name: 'SenseVoiceSmall (INT8)', location: 'host-local', preparation: { phase: 'ready' } },
    { id: 'cloud-whisper', name: 'Cloud Whisper', location: 'cloud', preparation: { phase: 'ready' } },
  ],
  selection: { providerId: 'sensevoice-local', language: 'auto' },
  maxAudioBytes: 4 * 1024 * 1024,
  maxDurationSeconds: 120,
}

/** One recorded request and the signal the drill aborted it with. */
export interface TranscribeCall {
  request: TranscriptionRequestLike
  signal: AbortSignal
}

interface PendingTranscription {
  resolve: (result: RemoteResultLike<SpeechTranscriptLike>) => void
  reject: (error: Error) => void
  call: TranscribeCall
}

/** Speech port whose readiness and transcription the test drives. */
export interface FakeSpeech {
  readonly port: SpeechPort
  readonly calls: {
    configure: Array<{ providerId?: string }>
    prepare: string[]
    transcribe: TranscribeCall[]
  }
  /** Replace the readiness snapshot; a pending `follow` loop yields it. */
  setCatalog(catalog: SpeechCatalogLike): void
  /** Settle the oldest pending transcription with recognized text. */
  succeed(text: string): Promise<void>
  /** Settle the oldest pending transcription with a provider failure. */
  fail(message: string): Promise<void>
  /** Reject the oldest pending transcription the way a lost carrier does. */
  reject(message: string): Promise<void>
}

/** Build a speech port and start with a ready catalog unless told otherwise. */
export function createFakeSpeech(init: { catalog?: SpeechCatalogLike | null } = {}): FakeSpeech {
  let catalog = init.catalog === undefined ? VOICE_CATALOG : init.catalog
  let wake: (() => void) | undefined
  const pending: PendingTranscription[] = []
  const calls: FakeSpeech['calls'] = { configure: [], prepare: [], transcribe: [] }

  const settle = async (result: RemoteResultLike<SpeechTranscriptLike>): Promise<void> => {
    const next = pending.shift()
    if (next === undefined) throw new Error('no pending transcription')
    next.resolve(result)
    await Promise.resolve()
  }

  const port: SpeechPort = {
    follow: signal => (async function* follow() {
      for (;;) {
        if (catalog !== null) yield catalog
        if (signal.aborted) return
        await new Promise<void>((resolve) => { wake = resolve })
        if (signal.aborted) return
      }
    })(),
    configure: async (patch: { providerId?: string }) => {
      calls.configure.push(patch)
      return { ok: true, value: undefined }
    },
    prepare: async (providerId: string) => {
      calls.prepare.push(providerId)
      return { ok: true, value: undefined }
    },
    transcribe: (request, signal) => new Promise((resolve, reject) => {
      const call = { request, signal }
      calls.transcribe.push(call)
      pending.push({ resolve, reject, call })
      signal.addEventListener('abort', () => {
        resolve({ ok: false, error: { message: 'transcription aborted' } })
      }, { once: true })
    }),
  }

  return {
    port,
    calls,
    setCatalog: (next) => {
      catalog = next
      const resume = wake
      wake = undefined
      resume?.()
    },
    async succeed(text) {
      await settle({ ok: true, value: { text, audioSeconds: 1, inferenceSeconds: 0.1 } })
    },
    async fail(message) {
      await settle({ ok: false, error: { message } })
    },
    async reject(message) {
      const next = pending.shift()
      if (next === undefined) throw new Error('no pending transcription')
      next.reject(new Error(message))
      await Promise.resolve()
    },
  }
}

/** One fake microphone take the view starts and stops. */
export class FakeCapture implements VoiceCapture {
  starts = 0
  stops = 0
  disposals = 0
  running = false
  /** Bytes the fake recorder produces; fixed so assertions can decode them back. */
  readonly wav = new Uint8Array([1, 2, 3, 4])
  /** Set to fail the next `start`, mimicking a denied or missing device. */
  failWith: CaptureFailure | null = null
  private interrupted: ((failure: CaptureFailure) => void) | undefined

  async start(onInterrupted?: (failure: CaptureFailure) => void): Promise<void> {
    this.starts += 1
    if (this.failWith !== null) {
      const failure = this.failWith
      this.failWith = null
      throw new Error(failure)
    }
    this.running = true
    this.interrupted = onInterrupted
  }

  /** Report the device disappearing the way a real track does. */
  dropDevice(): void {
    this.running = false
    this.interrupted?.('interrupted')
  }

  amplitude(): number { return this.running ? 0.4 : 0 }

  async stop(): Promise<Uint8Array> {
    this.stops += 1
    this.running = false
    return this.wav
  }

  async dispose(): Promise<void> {
    this.disposals += 1
    this.running = false
  }
}

/** Audio port whose permission state and captures the test drives. */
export interface FakeAudio {
  readonly port: VoiceAudioPort
  readonly captures: FakeCapture[]
  /** Permission state the next probe reports. */
  mic: MicrophoneState
  requestCalls: number
}

/**
 * Build an audio port; `grants` decides whether asking for permission succeeds.
 * @param init - initial permission state and whether a request is granted.
 */
export function createFakeAudio(init: { mic?: MicrophoneState; grants?: boolean } = {}): FakeAudio {
  const audio: FakeAudio = {
    captures: [],
    mic: init.mic ?? 'granted',
    requestCalls: 0,
    port: {
      createCapture: () => {
        const capture = new FakeCapture()
        audio.captures.push(capture)
        return capture
      },
      probePermission: async () => audio.mic,
      requestPermission: async () => {
        audio.requestCalls += 1
        const granted = init.grants ?? true
        audio.mic = granted ? 'granted' : 'denied'
        return granted
      },
    },
  }
  return audio
}
