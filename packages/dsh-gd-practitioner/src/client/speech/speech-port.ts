/**
 * The drill's voice dependency: DSH's experimental speech Remote (`ctx.remote.speech`).
 *
 * The plugin never registers a recognizer of its own. This port is a narrow view
 * of the Host namespace so the Client can be rendered against a stub in tests,
 * and so an absent namespace (official voice bundle disabled) is an ordinary
 * `undefined` instead of a crash.
 */
import type { RemoteResultLike } from '../remote-port.js'

/** Preparation phases DSH providers report; only the settled ones can transcribe. */
export type SpeechPreparationPhase =
  | 'unprepared'
  | 'ready'
  | 'standby'
  | 'cancelled'
  | 'downloading'
  | 'checking'
  | 'loading'
  | 'waking'
  | 'cancelling'
  | 'failed'

/** One registered recognizer as the top bar surfaces it. */
export interface SpeechProviderViewLike {
  id: string
  name: string
  location: 'host-local' | 'cloud'
  preparation: { phase: SpeechPreparationPhase }
}

/** Roster, persisted selection, and the Host's audio-intake limits. */
export interface SpeechCatalogLike {
  providers: readonly SpeechProviderViewLike[]
  selection: { providerId: string; language: string }
  maxAudioBytes: number
  maxDurationSeconds: number
}

/** Canonical WAV encoded as base64, with an explicit provider and language hint. */
export interface TranscriptionRequestLike {
  audioBase64: string
  providerId?: string
  language?: string
}

/** What one completed recognition returns. */
export interface SpeechTranscriptLike {
  text: string
  audioSeconds: number
  inferenceSeconds: number
}

/** The `speech` Remote operations this plugin consumes. */
export interface SpeechPort {
  /** Live readiness: an initial snapshot followed by every provider change. */
  follow(signal: AbortSignal): AsyncIterable<SpeechCatalogLike>
  configure(patch: { providerId?: string }): Promise<RemoteResultLike<void>>
  prepare(providerId: string): Promise<RemoteResultLike<void>>
  transcribe(
    request: TranscriptionRequestLike,
    signal: AbortSignal,
  ): Promise<RemoteResultLike<SpeechTranscriptLike>>
}

/**
 * Pick the `speech` namespace off the Client Remote service.
 * @param remote - `ctx.remote`; the namespace exists only while DSH's voice bundle is enabled.
 * @returns the namespace, or `undefined` when voice is not installed in this window.
 */
export function resolveSpeechPort(remote: unknown): SpeechPort | undefined {
  if (typeof remote !== 'object' || remote === null) return undefined
  const namespace = (remote as Record<string, unknown>)['speech']
  if (typeof namespace !== 'object' || namespace === null) return undefined
  const candidate = namespace as Partial<SpeechPort>
  const complete = typeof candidate.follow === 'function'
    && typeof candidate.transcribe === 'function'
    && typeof candidate.configure === 'function'
    && typeof candidate.prepare === 'function'
  return complete ? candidate as SpeechPort : undefined
}
