/**
 * Follow-up session for a finished Drill Attempt. One hook serves both the live
 * card (after Turn 1 was scored) and cold playback of a historical attempt, so
 * the four follow-up phases behave identically in both places.
 *
 * The hook owns only the Q&A surface: Turn 1's review stays in the Host record
 * and is never re-rendered from a follow-up turn.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { AttemptDetail, FollowUpMessage } from '../attempt/model'
import type { GdPracticeApi } from './api'
import { useAttemptNote, type AttemptNote } from './attempt-note'
import { audioBase64, type AudioRecorder } from './audio'
import type { DrillVoice } from './DrillWorkspace'
import { DRILL_CONSTANTS } from './drill'
import { NS } from './locale'
import { messageOf } from './message'

/** Four observable follow-up phases; `loading` covers the cold read itself. */
export type FollowUpPhase = 'loading' | 'ready' | 'recording' | 'draft' | 'streaming'

/** Phase names as the drill contract spells them, so the DOM stays self-describing. */
export const FOLLOW_UP_PHASE_ATTR: Record<FollowUpPhase, string> = {
  loading: 'loading',
  ready: 'follow_up_ready',
  recording: 'follow_up_recording',
  draft: 'follow_up_draft',
  streaming: 'follow_up_streaming',
}

export interface FollowUpSession {
  phase: FollowUpPhase
  /** Cold-read payload: the durable record and the Session follow-up history. */
  detail: AttemptDetail | undefined
  messages: readonly FollowUpMessage[]
  /** Answer text streamed so far in `streaming`. */
  reply: string
  draft: string
  hint: string | undefined
  error: string | undefined
  transcribing: boolean
  recordingSeconds: number
  /** Personal review note editor bound to the same attempt. */
  note: AttemptNote
  /** Follow-up questions need a finished, scored Turn 1 to stay locked against. */
  canAsk: boolean
  /** Start a question: record (voice) or open the draft (keyboard). */
  startQuestion: () => void
  /** Stop the current question: release the microphone and transcribe. */
  finishQuestion: () => void
  cancel: () => void
  setDraft: (text: string) => void
  send: () => void
  clearDraft: () => void
}

export interface FollowUpOptions {
  api: GdPracticeApi
  /** Attempt whose follow-ups this session owns; absent disables everything. */
  attemptId: string | undefined
  /** A historical attempt loads immediately; a live card waits for its review. */
  enabled: boolean
  /** Voice ports, absent in pure-keyboard mode. */
  voice: DrillVoice | undefined
  t: PropsLocale<typeof NS>['t']
}

/**
 * Load one attempt's cold record and drive its follow-up questions.
 *
 * @param options - data port, attempt identity, voice ports, and translator.
 * @returns the follow-up session rendered by the panel.
 */
export function useFollowUp({ api, attemptId, enabled, voice, t }: FollowUpOptions): FollowUpSession {
  const [phase, setPhase] = useState<FollowUpPhase>('loading')
  const [detail, setDetail] = useState<AttemptDetail | undefined>()
  const [messages, setMessages] = useState<readonly FollowUpMessage[]>([])
  const [reply, setReply] = useState('')
  const [draft, setDraftState] = useState('')
  const [hint, setHint] = useState<string | undefined>()
  const [error, setError] = useState<string | undefined>()
  const [transcribing, setTranscribing] = useState(false)
  const [recordingSeconds, setRecordingSeconds] = useState(0)
  const note = useAttemptNote({ api, attemptId, t })

  const phaseRef = useRef<FollowUpPhase>('loading')
  const alive = useRef(true)
  const sending = useRef(false)
  const recorderRef = useRef<AudioRecorder | undefined>(undefined)
  const transcribeAbort = useRef<AbortController | undefined>(undefined)
  const streamAbort = useRef<AbortController | undefined>(undefined)
  const recordingStartedAt = useRef(0)
  const tickTimer = useRef<number | undefined>(undefined)
  const capTimer = useRef<number | undefined>(undefined)
  const finishRef = useRef<() => void>(() => undefined)

  const enter = useCallback((next: FollowUpPhase): void => {
    phaseRef.current = next
    setPhase(next)
  }, [])

  const clearRecordingTimers = useCallback((): void => {
    if (tickTimer.current !== undefined) window.clearInterval(tickTimer.current)
    if (capTimer.current !== undefined) window.clearTimeout(capTimer.current)
    tickTimer.current = undefined
    capTimer.current = undefined
  }, [])

  const dropRecorder = useCallback((): AudioRecorder | undefined => {
    const recorder = recorderRef.current
    recorderRef.current = undefined
    return recorder
  }, [])

  useEffect(() => {
    alive.current = true
    if (!enabled || attemptId === undefined) {
      setDetail(undefined)
      setMessages([])
      enter('loading')
      return undefined
    }
    let live = true
    enter('loading')
    api.getAttemptDetail(attemptId)
      .then((next) => {
        if (!live) return
        setDetail(next)
        setMessages(next.followUps)
        note.load(next.attempt.userNote ?? '')
        setError(undefined)
        enter('ready')
      })
      .catch((cause: unknown) => {
        if (!live) return
        setError(messageOf(cause))
      })
    return () => {
      live = false
    }
  }, [api, attemptId, enabled, enter, note.load])

  const cancel = useCallback((): void => {
    if (phaseRef.current !== 'recording') return
    clearRecordingTimers()
    dropRecorder()?.dispose()
    transcribeAbort.current?.abort()
    transcribeAbort.current = undefined
    setTranscribing(false)
    setError(undefined)
    setHint(t('followUp.cancelled'))
    enter('ready')
  }, [clearRecordingTimers, dropRecorder, enter, t])

  const finishQuestion = useCallback((): void => {
    if (phaseRef.current !== 'recording') return
    clearRecordingTimers()
    const recorder = dropRecorder()
    const port = voice
    if (recorder === undefined || port === undefined) {
      // A hold that never acquired a microphone (or a keyboard-only drill)
      // falls through to typing instead of losing the gesture.
      enter('draft')
      return
    }
    const controller = new AbortController()
    transcribeAbort.current = controller
    setTranscribing(true)
    void (async () => {
      try {
        const audio = await recorder.stop(DRILL_CONSTANTS.MAX_FOLLOWUP_MS / 1000)
        if (!alive.current || controller.signal.aborted) return
        const transcript = await port.speech.transcribe({
          audioBase64: audioBase64(audio),
          ...port.providerId === undefined ? {} : { providerId: port.providerId },
          // Follow-ups are bilingual by design, so the provider auto-detects.
          language: 'auto',
        }, controller.signal)
        if (!alive.current || controller.signal.aborted) return
        setDraftState(transcript.text.trim())
        setError(undefined)
        enter('draft')
      } catch (cause: unknown) {
        if (!alive.current || controller.signal.aborted) return
        setDraftState('')
        setError(t('followUp.transcriptionFailed', { message: messageOf(cause) }))
        enter('draft')
      } finally {
        if (transcribeAbort.current === controller) {
          transcribeAbort.current = undefined
          setTranscribing(false)
        }
      }
    })()
  }, [clearRecordingTimers, dropRecorder, enter, t, voice])

  const startQuestion = useCallback((): void => {
    if (phaseRef.current !== 'ready' || detail?.attempt.status !== 'completed') return
    setError(undefined)
    setHint(undefined)
    const port = voice
    if (port === undefined) {
      setDraftState('')
      enter('draft')
      return
    }
    enter('recording')
    setRecordingSeconds(0)
    recordingStartedAt.current = Date.now()
    tickTimer.current = window.setInterval(() => {
      setRecordingSeconds(Math.floor((Date.now() - recordingStartedAt.current) / 1000))
    }, 500)
    capTimer.current = window.setTimeout(() => { finishRef.current() }, DRILL_CONSTANTS.MAX_FOLLOWUP_MS)
    void port.audio.start()
      .then((recorder) => {
        if (!alive.current || phaseRef.current !== 'recording') {
          recorder.dispose()
          return
        }
        recorderRef.current = recorder
      })
      .catch((cause: unknown) => {
        if (!alive.current) return
        clearRecordingTimers()
        setError(t('followUp.captureFailed', { message: messageOf(cause) }))
        enter('ready')
      })
  }, [clearRecordingTimers, detail?.attempt.status, enter, t, voice])

  const setDraft = useCallback((text: string): void => {
    setDraftState(text)
  }, [])

  const clearDraft = useCallback((): void => {
    if (phaseRef.current !== 'draft') return
    setDraftState('')
    setError(undefined)
    setHint(undefined)
    enter('ready')
  }, [enter])

  const send = useCallback((): void => {
    const question = draft.trim()
    if (attemptId === undefined || question === '' || phaseRef.current !== 'draft') return
    if (detail?.attempt.status !== 'completed') return
    if (sending.current) return
    sending.current = true
    setError(undefined)
    setHint(undefined)
    setReply('')
    setMessages(current => [...current, { role: 'user', text: question }])
    setDraftState('')
    enter('streaming')
    const controller = new AbortController()
    streamAbort.current = controller
    void (async () => {
      let answer = ''
      try {
        for await (const frame of api.sendFollowUp(attemptId, question, controller.signal)) {
          if (!alive.current || controller.signal.aborted) return
          if (frame.type === 'delta') {
            answer += frame.text
            setReply(answer)
            continue
          }
          if (frame.type === 'attempt') {
            setDetail(current => current === undefined ? current : { ...current, attempt: frame.attempt })
            continue
          }
          setError(t('followUp.failed'))
        }
        if (!alive.current || controller.signal.aborted) return
        if (answer !== '') setMessages(current => [...current, { role: 'assistant', text: answer }])
        setReply('')
        enter('ready')
      } catch (cause: unknown) {
        if (!alive.current || controller.signal.aborted) return
        setError(t('followUp.failed'))
        setHint(messageOf(cause))
        setReply('')
        // Keep the question so one retry does not require retyping it.
        setDraftState(question)
        enter('draft')
      } finally {
        sending.current = false
        if (streamAbort.current === controller) streamAbort.current = undefined
      }
    })()
  }, [api, attemptId, detail?.attempt.status, draft, enter, t])

  finishRef.current = finishQuestion

  useEffect(() => {
    const onBlur = (): void => { cancel() }
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('blur', onBlur)
      alive.current = false
      clearRecordingTimers()
      dropRecorder()?.dispose()
      transcribeAbort.current?.abort()
      transcribeAbort.current = undefined
      streamAbort.current?.abort()
      streamAbort.current = undefined
      // Leaving the card or the view releases the live Coach handle; a
      // mid-flight answer is kept by the Host until its turn ends.
      if (attemptId !== undefined) void api.releaseAttemptHandle(attemptId).catch(() => {})
    }
  }, [api, attemptId, cancel, clearRecordingTimers, dropRecorder])

  return {
    phase,
    detail,
    messages,
    reply,
    draft,
    hint,
    error,
    transcribing,
    recordingSeconds,
    note,
    canAsk: detail?.attempt.status === 'completed',
    startQuestion,
    finishQuestion,
    cancel,
    setDraft,
    send,
    clearDraft,
  }
}

/** Keyboard and pointer gestures the follow-up region shares with its container. */
export interface FollowUpPress {
  onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void
  onKeyUp: (event: ReactKeyboardEvent<HTMLElement>) => void
  onPointerDown: () => void
  onPointerUp: () => void
}

/**
 * `Space` is dual purpose in the follow-up region: a short press walks to the
 * next scenario card, a long press records a question. The primary button
 * mirrors the same hold.
 *
 * @param followUp - session the gestures drive.
 * @param onShortPress - what a short press does; the caller decides (next card).
 * @returns handlers to spread onto the drill container and primary button.
 */
export function useFollowUpPress(followUp: FollowUpSession, onShortPress: () => void): FollowUpPress {
  const timer = useRef<number | undefined>(undefined)
  const held = useRef(false)

  const clear = (): void => {
    if (timer.current !== undefined) window.clearTimeout(timer.current)
    timer.current = undefined
  }

  const pressStart = (): void => {
    if (followUp.phase !== 'ready') return
    held.current = false
    timer.current = window.setTimeout(() => {
      timer.current = undefined
      held.current = true
      followUp.startQuestion()
    }, DRILL_CONSTANTS.FOLLOWUP_LONG_PRESS_MS)
  }

  const pressEnd = (): void => {
    if (timer.current !== undefined) {
      clear()
      if (!held.current) onShortPress()
      held.current = false
      return
    }
    if (!held.current) return
    held.current = false
    followUp.finishQuestion()
  }

  return {
    onKeyDown(event) {
      if (event.key === 'Escape') {
        if (followUp.phase === 'recording') {
          event.preventDefault()
          followUp.cancel()
          return
        }
        if (followUp.phase === 'draft') {
          event.preventDefault()
          followUp.clearDraft()
        }
        return
      }
      if (event.key !== ' ' && event.code !== 'Space') return
      if (followUp.phase === 'draft') {
        event.preventDefault()
        followUp.send()
        return
      }
      if (followUp.phase !== 'ready') return
      event.preventDefault()
      pressStart()
    },
    onKeyUp(event) {
      if (event.key !== ' ' && event.code !== 'Space') return
      pressEnd()
    },
    onPointerDown() {
      pressStart()
    },
    onPointerUp() {
      pressEnd()
    },
  }
}
