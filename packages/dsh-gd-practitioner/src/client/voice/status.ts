/**
 * Voice readiness decisions, kept pure so the top status strip and the drill
 * mode are derived from one place: which provider is targeted, whether the
 * drill may speak at all, and what the reader should do next.
 */
import type { SpeechCatalogLike, SpeechProviderViewLike } from '../speech/speech-port.js'
import type { MicrophoneState } from './capture.js'

/** Provider the plugin targets by default: DSH's shipped offline recognizer. */
const DEFAULT_SPEECH_PROVIDER = 'sensevoice-local'

/** Preparation phases that can transcribe right away. */
const USABLE_PHASES = new Set(['ready', 'standby', 'waking'])

/** Everything the strip needs: roster, readiness, microphone, and reader intent. */
export interface VoiceState {
  /** False when this window has no `speech` Remote namespace at all. */
  speechPresent: boolean
  /** Latest complete readiness snapshot; `null` before the first one arrives. */
  catalog: SpeechCatalogLike | null
  /** False when the readiness stream failed or never delivered. */
  connected: boolean
  mic: MicrophoneState
  /** Provider the reader picked in the status strip, when it is registered. */
  selectedProviderId: string | null
  /** Plugin `Config.speechProviderId`, honored only while it is registered. */
  configuredProviderId: string | null
  /** True once the reader explicitly asked for pure keyboard mode. */
  keyboardOnly: boolean
}

/** One line of the status strip, in the order the reader can act on it. */
export type VoiceStatusKind =
  | 'ready'
  | 'no-speech'
  | 'no-provider'
  | 'provider-unready'
  | 'mic-denied'
  | 'mic-unsupported'
  | 'mic-prompt'
  | 'speech-error'

/** Derived strip content and drill mode. */
export interface VoiceStatusView {
  kind: VoiceStatusKind
  /** Which input the drill runs: PTT voice or the plain keyboard loop. */
  mode: 'voice' | 'keyboard'
  /** Provider transcriptions are sent to, when one is usable. */
  providerId: string | null
  providers: readonly { id: string; name: string; usable: boolean }[]
  /** Provider whose model resources the reader should prepare, if any. */
  prepareProviderId: string | null
  /** Whether the drill may speak with this roster and permission state. */
  canUseVoice: boolean
  /** Whether asking for microphone permission would move voice forward. */
  canRequestMic: boolean
}

/** Whether one provider can transcribe now. */
function isProviderUsable(provider: SpeechProviderViewLike | undefined): boolean {
  return provider !== undefined && USABLE_PHASES.has(provider.preparation.phase)
}

/**
 * Resolve the provider transcriptions target: the reader's pick, then the
 * configured id, then the shipped offline default, then DSH's own selection.
 * @param catalog - registered providers and persisted selection.
 * @param selected - reader's pick from the top bar.
 * @param configured - plugin row's `speechProviderId`.
 * @returns a registered provider id, or `null` when nothing is registered.
 */
function resolveProviderId(
  catalog: SpeechCatalogLike | null,
  selected: string | null,
  configured: string | null,
): string | null {
  if (catalog === null || catalog.providers.length === 0) return null
  const registered = (id: string | null): boolean =>
    id !== null && catalog.providers.some(provider => provider.id === id)
  for (const candidate of [selected, configured, DEFAULT_SPEECH_PROVIDER, catalog.selection.providerId]) {
    if (registered(candidate)) return candidate
  }
  // Nothing preferred is registered: any provider beats silently having no voice.
  return catalog.providers[0]?.id ?? null
}

/**
 * Decide the strip content and whether the drill speaks or types.
 * @param state - roster, readiness, microphone, and reader intent.
 * @returns the strip view; `mode` is `keyboard` whenever voice cannot work.
 */
export function voiceStatus(state: VoiceState): VoiceStatusView {
  const catalog = state.catalog
  const providerId = resolveProviderId(catalog, state.selectedProviderId, state.configuredProviderId)
  const provider = catalog?.providers.find(item => item.id === providerId)
  const providers = (catalog?.providers ?? []).map(item => ({
    id: item.id,
    name: item.name,
    usable: isProviderUsable(item),
  }))
  const base = {
    providerId,
    providers,
    prepareProviderId: null as string | null,
    canUseVoice: false,
    canRequestMic: false,
  }

  const kind = ((): VoiceStatusKind => {
    if (!state.speechPresent) return 'no-speech'
    if (!state.connected || catalog === null) return 'speech-error'
    if (catalog.providers.length === 0) return 'no-provider'
    if (state.mic === 'unsupported') return 'mic-unsupported'
    if (state.mic === 'denied') return 'mic-denied'
    if (!isProviderUsable(provider)) return 'provider-unready'
    if (state.mic === 'prompt') return 'mic-prompt'
    return 'ready'
  })()

  // Only an authorized microphone counts: a prompt raised inside a timed turn is
  // exactly the interruption the preflight exists to prevent.
  const usable = kind === 'ready'
  return {
    ...base,
    kind,
    mode: usable && !state.keyboardOnly ? 'voice' : 'keyboard',
    canUseVoice: usable,
    prepareProviderId: kind === 'provider-unready' ? providerId : null,
    canRequestMic: kind === 'mic-prompt' && !state.keyboardOnly,
  }
}
