/**
 * One Push-to-Talk recording at the browser audio boundary: record while held, stop
 * and transcribe on release, keep the WAV in memory when recognition fails, and
 * release the microphone the moment the page hides or the view unmounts.
 *
 * The hook never touches the drill state machine; it reports what the audio and
 * speech ports did, and the workspace decides which phase that means.
 */
import { useCallback, useEffect, useRef, useState } from 'react'

import type { SpeechPort } from '../speech/speech-port.js'
import {
  audioBase64,
  type VoiceAudioPort,
  type VoiceCapture,
  type VoiceDegradeReason,
} from './capture.js'

/** What one recording produced, in the order the workspace reacts to it. */
export type PushToTalkEvent =
  | { type: 'transcript'; text: string }
  | { type: 'empty' }
  | { type: 'failure'; message: string }
  /** The device went away mid-recording; the drill returns to waiting without sending audio. */
  | { type: 'interrupted' }
  | { type: 'degraded'; reason: VoiceDegradeReason }

/** Ports and selection one recording runs with. */
export interface PushToTalkOptions {
  speech: SpeechPort
  audio: VoiceAudioPort
  providerId: string
  /** Formal turns carry the deck's card language. */
  language: string
  maxDurationSeconds: number
  onEvent: (event: PushToTalkEvent) => void
}

/** The recording's observable state and controls. */
export interface PushToTalkHandle {
  /** True from the press until the capture stops. */
  recording: boolean
  /** True while a finished recording is kept for a retry. */
  retained: boolean
  press(): void
  release(): void
  /** Stop and throw the current recording away without sending audio. */
  abort(): void
  /** Recognize the retained recording again. */
  retry(): void
  /** Drop the retained recording and the transcript it produced. */
  drop(): void
  amplitude(): number
}

/**
 * Own one Push-to-Talk recording.
 * @param options - the ports and selection, or `null` in pure keyboard mode.
 * @returns the recording state and its controls.
 */
export function usePushToTalk(options: PushToTalkOptions | null): PushToTalkHandle {
  const live = useRef(options)
  live.current = options
  const [recording, setRecording] = useState(false)
  const [retained, setRetained] = useState(false)
  const capture = useRef<VoiceCapture | null>(null)
  const transcribing = useRef<AbortController | null>(null)
  const audio = useRef<string | null>(null)
  /** Bumped by every recording so a late recognition result is dropped, not shown. */
  const run = useRef(0)
  const started = useRef(false)
  const stopping = useRef(false)

  const emit = useCallback((event: PushToTalkEvent) => {
    live.current?.onEvent(event)
  }, [])

  /** Run one recognition and report what it produced. */
  const recognize = useCallback(async (encoded: string, current: number): Promise<void> => {
    const settings = live.current
    if (settings === null) return
    const abort = new AbortController()
    transcribing.current = abort
    let result: Awaited<ReturnType<SpeechPort['transcribe']>>
    try {
      result = await settings.speech.transcribe({
        audioBase64: encoded,
        providerId: settings.providerId,
        language: settings.language,
      }, abort.signal)
    } catch (error) {
      // A transport failure is a failed recognition, never a stuck drill.
      if (current !== run.current) return
      transcribing.current = null
      emit({ type: 'failure', message: error instanceof Error ? error.message : String(error) })
      return
    }
    if (current !== run.current) return
    transcribing.current = null
    if (!result.ok) {
      emit({ type: 'failure', message: result.error.message })
      return
    }
    const text = result.value.text.trim()
    if (text === '') {
      emit({ type: 'empty' })
      return
    }
    emit({ type: 'transcript', text })
  }, [emit])

  const stop = useCallback(async (current: number): Promise<void> => {
    const active = capture.current
    if (active === null) return
    capture.current = null
    setRecording(false)
    let bytes: Uint8Array
    try {
      bytes = await active.stop(live.current?.maxDurationSeconds ?? 120)
    } catch (error) {
      if (current !== run.current) return
      emit({ type: 'failure', message: error instanceof Error ? error.message : String(error) })
      return
    }
    if (current !== run.current) return
    const encoded = audioBase64(bytes)
    audio.current = encoded
    setRetained(true)
    await recognize(encoded, current)
  }, [emit, recognize])

  const press = useCallback(() => {
    const settings = live.current
    if (settings === null || capture.current !== null) return
    const active = settings.audio.createCapture()
    capture.current = active
    started.current = false
    stopping.current = false
    const current = ++run.current
    setRecording(true)
    void active.start((failure) => {
      if (current !== run.current) return
      capture.current = null
      setRecording(false)
      // A track that ends mid-recording aborts the recording, not the whole voice mode.
      if (failure === 'interrupted') {
        emit({ type: 'interrupted' })
        return
      }
      emit({ type: 'degraded', reason: failure === 'permission' ? 'permission' : 'unavailable' })
    }).then(() => {
      if (current !== run.current) return
      started.current = true
      if (stopping.current) void stop(current)
    }).catch((error: unknown) => {
      if (current !== run.current) return
      capture.current = null
      setRecording(false)
      // A capture that never opened leaves no recording to finish, so voice degrades
      // instead of stranding the drill in a recording phase without a recording.
      emit({ type: 'degraded', reason: error instanceof Error && error.message === 'permission'
        ? 'permission'
        : 'unavailable' })
    })
  }, [emit, stop])

  const release = useCallback(() => {
    if (capture.current === null) return
    stopping.current = true
    if (started.current) void stop(run.current)
  }, [stop])

  const retry = useCallback(() => {
    const retainedAudio = audio.current
    if (retainedAudio === null) return
    const current = ++run.current
    setRecording(false)
    void recognize(retainedAudio, current)
  }, [recognize])

  const drop = useCallback(() => {
    audio.current = null
    setRetained(false)
  }, [])

  const abort = useCallback(() => {
    run.current += 1
    stopping.current = true
    const active = capture.current
    capture.current = null
    transcribing.current?.abort()
    transcribing.current = null
    setRecording(false)
    if (active !== null) void active.dispose()
  }, [])

  const amplitude = useCallback(() => capture.current?.amplitude() ?? 0, [])

  // Leaving the view, or losing voice availability mid-recording, must never leave
  // the microphone indicator on.
  useEffect(() => () => { abort() }, [abort])
  const keyboardOnly = options === null
  useEffect(() => {
    if (keyboardOnly) abort()
  }, [abort, keyboardOnly])

  return { recording, retained, press, release, abort, retry, drop, amplitude }
}
