/**
 * Browser port over DSH's official `ctx.remote.speech` namespace. The plugin
 * never ships its own recognizer: it reads the provider roster, follows
 * readiness, drives preparation, and transcribes one WAV at a time.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-gateway/client'
import type {} from '@deepseek-ai/dsh-experimental-api-speech-to-text/remote'
import type {
  SpeechCatalog,
  TranscriptionRequest,
} from '@deepseek-ai/dsh-experimental-api-speech-to-text/types'
import type {
  SpeechProviderId,
  SpeechSelectionPatch,
  Transcript,
} from '@deepseek-ai/dsh-experimental-speech-to-text/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'

/** Browser-side speech port; the production implementation unwraps Remote envelopes. */
export interface SpeechPort {
  /** Read provider choices and audio limits without preparing anything. */
  catalog(): Promise<SpeechCatalog>
  /** Observe readiness changes until the returned disposer runs. */
  follow(onCatalog: (catalog: SpeechCatalog) => void): () => void
  /** Persist the user's recognition preference. */
  configure(patch: SpeechSelectionPatch): Promise<void>
  /** Start or join the Host-owned preparation task. */
  prepare(providerId: SpeechProviderId): Promise<void>
  /** Cancel preparation. */
  cancelPreparation(providerId: SpeechProviderId): Promise<void>
  /** Transcribe one WAV; rejects when the provider fails or the caller cancels. */
  transcribe(request: TranscriptionRequest, signal: AbortSignal): Promise<Transcript>
}

/** Unwrap one RemoteResult call while keeping its argument list. */
async function unwrap<T>(call: () => Promise<RemoteResult<T>>): Promise<T> {
  const result = await call()
  if (!result.ok) throw result.error
  return result.value
}

/**
 * Build the production speech port. Each call resolves `ctx.remote.speech` at
 * invocation time because the official voice bundle may mount after this
 * plugin's browser entry.
 *
 * @param ctx - browser plugin context carrying the mounted Remote namespace.
 */
export function createRemoteSpeech(ctx: Context): SpeechPort {
  return {
    catalog: () => unwrap(() => ctx.remote.speech.catalog()),
    follow(onCatalog) {
      const controller = new AbortController()
      void (async () => {
        try {
          for await (const catalog of ctx.remote.speech.follow(controller.signal)) {
            if (!controller.signal.aborted) onCatalog(catalog)
          }
        } catch {
          // A dropped readiness stream leaves the last snapshot in place; the
          // next catalog probe refreshes it.
        }
      })()
      return () => { controller.abort() }
    },
    configure: patch => unwrap(() => ctx.remote.speech.configure(patch)),
    prepare: providerId => unwrap(() => ctx.remote.speech.prepare(providerId)),
    cancelPreparation: providerId =>
      unwrap(() => ctx.remote.speech.cancelPreparation(providerId)),
    transcribe: (request, signal) => unwrap(() => ctx.remote.speech.transcribe(request, signal)),
  }
}
