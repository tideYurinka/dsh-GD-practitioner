/**
 * Voice runtime of one Scenario Drill view: it probes the microphone and DSH's
 * speech readiness once for the whole view (not per scenario card), remembers
 * the reader's provider choice, and derives whether the drill speaks or types.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'

import type { SpeechCatalogLike, SpeechPort } from '../speech/speech-port.js'
import type { MicrophoneState, VoiceAudioPort, VoiceDegradeReason } from './capture.js'
import { voiceStatus, type VoiceStatusView } from './status.js'

/** Everything the top status strip and the drill workspace consume. */
export interface VoiceRuntime {
  /** Readiness-derived strip content and input mode. */
  status: VoiceStatusView
  speech: SpeechPort | undefined
  audio: VoiceAudioPort | undefined
  catalog: SpeechCatalogLike | null
  /** Target another registered provider; DSH's persisted selection follows it. */
  selectProvider(providerId: string): void
  /** Ask the browser for microphone access, then re-read the permission. */
  authorizeMic(): void
  /** Start preparing the targeted provider's model resources. */
  prepareProvider(): void
  /** The reader wants the plain keyboard loop. */
  useKeyboardOnly(): void
  /** The reader wants Push-to-Talk again. */
  useVoice(): void
  /** Re-read the microphone permission and the readiness snapshot. */
  refresh(): void
  /** A capture failed badly enough that voice cannot continue in this view. */
  reportCaptureFailure(reason: VoiceDegradeReason): void
}

/**
 * Own the voice preflight for one view.
 * @param input - the speech and audio ports, plus the plugin row's provider preference.
 * @returns the derived status plus the reader's actions on it.
 */
export function useVoiceRuntime(input: {
  speech: SpeechPort | undefined
  audio: VoiceAudioPort | undefined
  configuredProviderId: string | null
}): VoiceRuntime {
  const { speech, audio, configuredProviderId } = input
  const [catalog, setCatalog] = useState<SpeechCatalogLike | null>(null)
  const [connected, setConnected] = useState(false)
  const [mic, setMic] = useState<MicrophoneState>('prompt')
  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(null)
  const [keyboardOnly, setKeyboardOnly] = useState(false)
  const [nonce, setNonce] = useState(0)

  // The microphone permission is the one browser fact that never streams.
  useEffect(() => {
    if (audio === undefined) {
      setMic('unsupported')
      return
    }
    let cancelled = false
    void audio.probePermission().then((state) => {
      if (!cancelled) setMic(state)
    })
    return () => { cancelled = true }
  }, [audio, nonce])

  // Readiness streams from the Host; a Client without streams falls back to one read.
  useEffect(() => {
    if (speech === undefined) {
      setConnected(false)
      setCatalog(null)
      return
    }
    const abort = new AbortController()
    let cancelled = false
    void (async () => {
      try {
        for await (const snapshot of speech.follow(abort.signal)) {
          if (cancelled) return
          setCatalog(snapshot)
          setConnected(true)
        }
      } catch {
        if (!cancelled) setConnected(false)
      }
    })()
    return () => {
      cancelled = true
      abort.abort()
    }
  }, [speech, nonce])

  const status = useMemo(() => voiceStatus({
    speechPresent: speech !== undefined,
    catalog,
    connected,
    mic,
    selectedProviderId,
    configuredProviderId,
    keyboardOnly,
  }), [catalog, configuredProviderId, connected, keyboardOnly, mic, selectedProviderId, speech])

  const selectProvider = useCallback((providerId: string) => {
    setSelectedProviderId(providerId)
    if (speech === undefined) return
    void speech.configure({ providerId })
  }, [speech])

  const authorizeMic = useCallback(() => {
    if (audio === undefined) return
    void audio.requestPermission().then(async (granted) => {
      const next = await audio.probePermission()
      setMic(granted ? next : 'denied')
    })
  }, [audio])

  const prepareProvider = useCallback(() => {
    if (speech === undefined) return
    const providerId = status.prepareProviderId ?? status.providerId
    if (providerId === null) return
    void speech.prepare(providerId)
  }, [speech, status.prepareProviderId, status.providerId])

  const useKeyboardOnly = useCallback(() => { setKeyboardOnly(true) }, [])

  const useVoice = useCallback(() => { setKeyboardOnly(false) }, [])

  const refresh = useCallback(() => { setNonce(value => value + 1) }, [])

  const reportCaptureFailure = useCallback((reason: VoiceDegradeReason) => {
    setKeyboardOnly(true)
    setMic(reason === 'permission' ? 'denied' : 'unsupported')
  }, [])

  return {
    status,
    speech,
    audio,
    catalog,
    selectProvider,
    authorizeMic,
    prepareProvider,
    useKeyboardOnly,
    useVoice,
    refresh,
    reportCaptureFailure,
  }
}
