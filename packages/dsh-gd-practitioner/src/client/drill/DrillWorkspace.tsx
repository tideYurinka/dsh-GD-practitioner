/**
 * One scenario's drill workspace: the fixed-height top timer bar, the
 * independently scrolling content pane with sticky auto-scroll, and the
 * fixed-height action dock.
 *
 * The dock is the geometric anchor of the drill: its centre column always holds
 * the same mounted primary button, and every other control lives in the two
 * side columns, so no phase, reveal tick, card expansion, or voice status can
 * move it.
 *
 * Two input paths share that geometry. Keyboard mode types during `speaking`
 * and submits with Enter. Voice mode records while the primary button or Space
 * is held, freezes the clock into `transcribing`, and reviews the recognized
 * transcript in `editing` without stealing focus.
 */
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type UIEvent as ReactUIEvent,
} from 'react'

import type { ScenarioDetail } from '../../shared/contract.js'
import type { SpeechPort } from '../speech/speech-port.js'
import type { VoiceAudioPort, VoiceDegradeReason } from '../voice/capture.js'
import type { DrillTranslate, GdPracticePort } from '../remote-port.js'
import { usePushToTalk, type PushToTalkEvent } from '../voice/usePushToTalk.js'
import { Waveform } from '../voice/Waveform.js'
import { AttemptReviewPanel } from '../review/AttemptReviewPanel.js'
import { FollowUpPanel } from '../review/FollowUpPanel.js'
import type { AttemptReview } from '../review/use-attempt-reviews.js'
import { useFollowUp } from '../review/use-follow-up.js'
import styles from './DrillWorkspace.module.css'
import { SpeakingCardDrawer } from './SpeakingCardDrawer.js'
import {
  createDrillState,
  DRILL_CONSTANTS,
  DRILL_WPMS,
  formatSeconds,
  isArrowBlocked,
  isFollowUpPhase,
  isLatestTurnVisible,
  pttDebounceBlocked,
  reduceDrill,
  revealedText,
  revealDelayMs,
  speakingBand,
  toDrillWpm,
  waitLatencyBand,
  type DrillAction,
  type DrillNotice,
  type DrillPhase,
  type DrillSubmission,
  type DrillWpm,
  type TimerBand,
} from './machine.js'

/** Everything a voice drill needs to capture, transcribe, and degrade safely. */
export interface DrillVoiceConfig {
  speech: SpeechPort
  audio: VoiceAudioPort
  /** Provider transcriptions are sent to explicitly, so DSH's selection cannot drift mid-turn. */
  providerId: string
  /** Deck card language, passed as the formal turn's ASR hint. */
  language: string
  /** Recording cap, already narrowed so the WAV stays under the Host's byte limit. */
  maxDurationSeconds: number
  /** Called when the microphone cannot be used and the drill must type instead. */
  onDegraded: (reason: VoiceDegradeReason) => void
}

/** Props of the drill workspace. */
export interface DrillWorkspaceProps {
  detail: ScenarioDetail
  stageLabel: string | undefined
  wpm: DrillWpm
  t: DrillTranslate
  onWpmChange: (wpm: DrillWpm) => void
  /** Voice capture; absent when the drill runs in pure keyboard mode. */
  voice?: DrillVoiceConfig
  /** Hands one finished turn to the caller, which persists it and follows its review. */
  onSubmit?: (submission: DrillSubmission) => void
  /** The live review of this scenario's attempt, once one has been submitted. */
  review?: AttemptReview | undefined
  /** Re-evaluates a failed attempt with the transcript and timers it saved. */
  onRetry?: (() => void) | undefined
  /** `gdPractice` port, used by the post-review follow-up panel. */
  port?: GdPracticePort | undefined
  /** Forgets the current review so the next submission is a brand-new attempt. */
  onRedrill?: (() => void) | undefined
  onNavigate: (direction: -1 | 1) => void
}

/** A scroll this close to the bottom still counts as following the stream. */
const STICKY_SLACK_PX = 8
/** Timer display refresh; the displayed value keeps one decimal. */
const TIMER_TICK_MS = 100

/** Whether a key event originated in a text field or a native control. */
function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  return target.closest('input, textarea, select, button, a[href], [contenteditable=""], [contenteditable="true"]') !== null
}

/** Whether a modal owns the foreground; the drill must not steal its keys. */
function hasForegroundModal(): boolean {
  return document.querySelector('[role="dialog"][aria-modal="true"]') !== null
}

/** IME composition and its legacy keyCode signal. */
function isComposing(event: ReactKeyboardEvent): boolean {
  // keyCode 229 is the legacy signal engines emit without isComposing.
  return event.nativeEvent.isComposing || event.keyCode === 229
}

/** Modifier chords belong to the host, never to the drill. */
function hasModifier(event: ReactKeyboardEvent): boolean {
  return event.ctrlKey || event.metaKey || event.altKey || event.nativeEvent.getModifierState('AltGraph')
}

/** Face of the mounted primary button; `undefined` means the turn is over. */
interface PrimaryFace {
  label: string
  key?: string
  disabled?: boolean
}

/**
 * A phase's face, plus the voice-mode override where holding the button means
 * recording rather than typing.
 */
interface PhaseFace extends PrimaryFace {
  /** The same control in voice mode when it differs from keyboard mode. */
  voice?: PrimaryFace
}

/**
 * One face per phase, shared by both input modes; a phase with no entry has
 * been submitted and the drill has nothing left to start.
 */
const PRIMARY_FACES: Partial<Record<DrillPhase, PhaseFace>> = {
  comprehending: { label: 'dock.finishComprehension', key: 'Space' },
  revealing: { label: 'dock.jumpIn', key: 'Space' },
  waiting: { label: 'dock.startSpeaking', key: 'Space', voice: { label: 'dock.holdToSpeak', key: 'Space' } },
  speaking: { label: 'dock.submit', key: 'Enter', voice: { label: 'dock.releaseToFinish' } },
  transcribing: { label: 'dock.transcribing', disabled: true },
  editing: { label: 'dock.submit', key: 'Space' },
  failed: { label: 'dock.retry', key: 'Space' },
  follow_up_ready: { label: 'dock.nextCard', key: 'Space' },
  follow_up_recording: { label: 'dock.recordingFollowUp' },
  follow_up_draft: { label: 'dock.sendFollowUp', key: 'Space' },
  follow_up_streaming: { label: 'dock.followUpStreaming', disabled: true },
}

/** Localized copy for each guard notice. */
const NOTICE_LABELS: Record<DrillNotice, string> = {
  reveal_debounced: 'notice.revealDebounced',
  empty_response: 'notice.emptyResponse',
  tap_too_short: 'notice.tapTooShort',
}

/** Timer value and colour band the top bar shows for the current phase. */
function timerFace(phase: DrillPhase, waitTimeMs: number, speakingTimeMs: number): {
  ms: number
  band: TimerBand
} {
  if (phase === 'waiting') return { ms: waitTimeMs, band: waitLatencyBand(waitTimeMs) }
  // Recognition and review keep the frozen speaking length on screen.
  if (phase === 'speaking' || phase === 'transcribing' || phase === 'editing') {
    return { ms: speakingTimeMs, band: speakingBand(speakingTimeMs) }
  }
  // A failed review keeps the timings the attempt was answered with, and the
  // follow-up loop keeps the frozen speaking length of the attempt it reviews.
  if (phase === 'failed' || isFollowUpPhase(phase)) return { ms: speakingTimeMs, band: 'muted' }
  return { ms: 0, band: 'muted' }
}

/**
 * Render the drill workspace for one scenario card.
 * @param props - the scenario, the persisted pace, and the view's ports.
 */
export function DrillWorkspace({
  detail,
  stageLabel,
  wpm,
  t,
  onWpmChange,
  voice,
  onSubmit,
  review,
  onRetry,
  port,
  onRedrill,
  onNavigate,
}: DrillWorkspaceProps) {
  const [state, setState] = useState(() => createDrillState({
    scenarioId: detail.id,
    latestTurnText: detail.latestTurn.text,
    wpm,
    now: Date.now(),
  }))
  const [response, setResponse] = useState('')
  const [sticky, setSticky] = useState(true)
  const responseId = useId()

  const containerRef = useRef<HTMLElement | null>(null)
  const paneRef = useRef<HTMLDivElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const responseRef = useRef('')
  const submittedRef = useRef<DrillSubmission | null>(null)
  const stateRef = useRef(state)
  stateRef.current = state
  const voiceMode = voice !== undefined
  /** Clock reading of the follow-up press that may still be a short tap. */
  const followUpPressedAt = useRef(0)
  /** True while a follow-up recording was started by holding the primary button. */
  const followUpPointer = useRef(false)

  // The review only becomes playable once its attempt is stored, so the panel's
  // cold read starts after the settled event carries the attempt id.
  const followUp = useFollowUp({
    port,
    attemptId: review?.status === 'completed' ? review.attemptId : undefined,
  })

  const dispatch = useCallback((action: DrillAction) => {
    setState(current => reduceDrill(current, action))
  }, [])

  /** Return the keyboard to the drill so the next shortcut is not dead. */
  const focusDrill = useCallback(() => { containerRef.current?.focus() }, [])

  /** One recognition outcome becomes one phase transition. */
  const handleVoiceEvent = useCallback((event: PushToTalkEvent) => {
    const now = Date.now()
    if (isFollowUpPhase(stateRef.current.phase)) {
      switch (event.type) {
        case 'transcript':
          dispatch({ type: 'followUpTranscribed', question: event.text, now })
          return
        case 'empty':
          dispatch({ type: 'failFollowUpTranscription', message: t('voice.transcribeEmpty'), now })
          return
        case 'failure':
          dispatch({
            type: 'failFollowUpTranscription',
            message: t('voice.transcribeFailed', { message: event.message }),
            now,
          })
          return
        case 'degraded':
          voice?.onDegraded(event.reason)
          dispatch({ type: 'cancelFollowUpRecording', now })
          return
        case 'interrupted':
          dispatch({ type: 'cancelFollowUpRecording', now })
          return
      }
    }
    switch (event.type) {
      case 'transcript':
        setResponse(event.text)
        responseRef.current = event.text
        dispatch({ type: 'finishTranscribing', transcript: event.text, now })
        return
      case 'empty':
        dispatch({ type: 'failTranscribing', message: t('voice.transcribeEmpty'), now })
        return
      case 'failure':
        dispatch({ type: 'failTranscribing', message: t('voice.transcribeFailed', { message: event.message }), now })
        return
      case 'degraded':
        voice?.onDegraded(event.reason)
        dispatch({ type: 'cancelSpeaking', waitTimeMs: stateRef.current.waitTimeMs, now, notice: null })
        return
      case 'interrupted':
        dispatch({ type: 'cancelSpeaking', waitTimeMs: stateRef.current.waitTimeMs, now, notice: null })
        return
    }
  }, [dispatch, t, voice])

  // A follow-up recording is bilingual by nature, so it asks the recognizer to
  // detect the language instead of borrowing the deck's card language.
  const followUpVoice = isFollowUpPhase(state.phase)
  const ptt = usePushToTalk(voice === undefined ? null : {
    speech: voice.speech,
    audio: voice.audio,
    providerId: voice.providerId,
    language: followUpVoice ? 'auto' : voice.language,
    maxDurationSeconds: followUpVoice
      ? DRILL_CONSTANTS.MAX_FOLLOWUP_MS / 1000
      : voice.maxDurationSeconds,
    onEvent: handleVoiceEvent,
  })
  const pttRef = useRef(ptt)
  pttRef.current = ptt

  /** Start a Push-to-Talk recording from `waiting` or, after the debounce, from `revealing`. */
  const pressToTalk = useCallback(() => {
    if (voice === undefined) return
    const now = Date.now()
    const current = stateRef.current
    if (current.phase === 'revealing') {
      if (pttDebounceBlocked(current, now)) {
        dispatch({ type: 'interruptReveal', now })
        focusDrill()
        return
      }
      pttRef.current.press()
      dispatch({ type: 'interruptReveal', now })
      focusDrill()
      return
    }
    if (current.phase !== 'waiting') return
    pttRef.current.press()
    dispatch({ type: 'startSpeaking', waitTimeMs: now - current.phaseEnteredAt, now })
    focusDrill()
  }, [dispatch, focusDrill, voice])

  /** Finish the recording: a tap shorter than the guard sends no audio at all. */
  const releaseToTalk = useCallback(() => {
    const current = stateRef.current
    if (current.phase !== 'speaking' || current.submission !== null) return
    const now = Date.now()
    const elapsed = now - current.phaseEnteredAt
    if (elapsed < DRILL_CONSTANTS.MIN_PTT_SPEAK_MS) {
      pttRef.current.abort()
      dispatch({ type: 'cancelSpeaking', waitTimeMs: current.waitTimeMs, now, notice: 'tap_too_short' })
      return
    }
    pttRef.current.release()
    dispatch({
      type: 'suspendSpeaking',
      speakingTimeMs: Math.min(elapsed, DRILL_CONSTANTS.MAX_SPEAKING_MS),
      now,
    })
  }, [dispatch])

  /** Cancel recognition without losing the recording. */
  const cancelTranscription = useCallback(() => {
    pttRef.current.abort()
    dispatch({ type: 'cancelTranscribing', now: Date.now() })
    focusDrill()
  }, [dispatch, focusDrill])

  /** Hold Space or the primary button to record one voice follow-up. */
  const pressFollowUp = useCallback(() => {
    if (voice === undefined) return
    const current = stateRef.current
    if (current.phase !== 'follow_up_ready') return
    const now = Date.now()
    followUpPressedAt.current = now
    pttRef.current.press()
    dispatch({ type: 'startFollowUpRecording', now })
    focusDrill()
  }, [dispatch, focusDrill, voice])

  /**
   * Release a follow-up press: a tap shorter than the long-press threshold is
   * the "next card" gesture, anything longer finishes the question.
   */
  const releaseFollowUp = useCallback(() => {
    const current = stateRef.current
    if (current.phase !== 'follow_up_recording') return
    // The button's own pointerup and the window fallback can both land on one
    // release; only the first may act, or a short tap would skip two cards.
    if (followUpPressedAt.current === 0) return
    const now = Date.now()
    const held = now - followUpPressedAt.current
    followUpPressedAt.current = 0
    if (held < DRILL_CONSTANTS.FOLLOWUP_LONG_PRESS_MS) {
      pttRef.current.abort()
      dispatch({ type: 'cancelFollowUpRecording', now })
      onNavigate(1)
      return
    }
    pttRef.current.release()
  }, [dispatch, onNavigate])

  /** Cancel a follow-up recording without sending audio. */
  const cancelFollowUp = useCallback(() => {
    const current = stateRef.current
    if (current.phase !== 'follow_up_recording') return
    followUpPressedAt.current = 0
    pttRef.current.abort()
    dispatch({ type: 'cancelFollowUpRecording', now: Date.now() })
    focusDrill()
  }, [dispatch, focusDrill])

  /** Send the drafted follow-up and stream the coach's short answer into the panel. */
  const sendFollowUp = useCallback(() => {
    const current = stateRef.current
    if (current.phase !== 'follow_up_draft') return
    const question = current.followUpDraft.trim()
    const now = Date.now()
    dispatch({ type: 'submitFollowUp', now })
    focusDrill()
    if (question === '') return
    void followUp.send(question, text => { dispatch({ type: 'followUpDelta', text }) }).then((outcome) => {
      if (outcome.kind === 'settled') dispatch({ type: 'followUpSettled', now: Date.now() })
      else if (outcome.kind === 'failed') dispatch({ type: 'followUpFailed', message: outcome.message, now: Date.now() })
    })
  }, [dispatch, focusDrill, followUp])

  /** Throw the drafted follow-up away and return to the ready prompt. */
  const clearFollowUpDraft = useCallback(() => {
    dispatch({ type: 'clearFollowUpDraft', now: Date.now() })
    focusDrill()
  }, [dispatch, focusDrill])

  /** Start the same scenario over as a brand-new attempt. */
  const redrill = useCallback(() => {
    pttRef.current.abort()
    pttRef.current.drop()
    submittedRef.current = null
    setResponse('')
    responseRef.current = ''
    dispatch({ type: 'redrill', now: Date.now() })
    onRedrill?.()
    focusDrill()
  }, [dispatch, focusDrill, onRedrill])

  // The drill owns the keyboard while it is on screen.
  useEffect(() => { containerRef.current?.focus() }, [])

  // A held primary button also finishes when the pointer is released outside it,
  // in either the formal turn or the follow-up recorder.
  const releaseActiveRef = useRef<() => void>(() => {})
  releaseActiveRef.current = () => {
    if (stateRef.current.phase === 'follow_up_recording') releaseFollowUp()
    else releaseToTalk()
  }
  useEffect(() => {
    if (!ptt.recording) return
    const finish = (): void => { releaseActiveRef.current() }
    window.addEventListener('pointerup', finish)
    window.addEventListener('pointercancel', finish)
    return () => {
      window.removeEventListener('pointerup', finish)
      window.removeEventListener('pointercancel', finish)
    }
  }, [ptt.recording])

  // Losing the page must release the microphone and abort recognition at once.
  useEffect(() => {
    if (voice === undefined) return
    const interrupt = (): void => {
      const current = stateRef.current
      if (current.phase === 'follow_up_recording') {
        pttRef.current.abort()
        dispatch({ type: 'cancelFollowUpRecording', now: Date.now() })
        return
      }
      if (current.phase === 'speaking') {
        pttRef.current.abort()
        dispatch({ type: 'cancelSpeaking', waitTimeMs: current.waitTimeMs, now: Date.now(), notice: null })
        return
      }
      if (current.phase === 'transcribing') cancelTranscription()
    }
    const onBlur = (): void => { interrupt() }
    const onVisibility = (): void => { if (document.hidden) interrupt() }
    window.addEventListener('blur', onBlur)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('blur', onBlur)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [cancelTranscription, dispatch, voice])

  // Paced reveal: one word per beat, then the response clock opens.
  useEffect(() => {
    if (state.phase !== 'revealing') return
    const delay = revealDelayMs(state)
    const timer = window.setTimeout(() => { dispatch({ type: 'advanceReveal', now: Date.now() }) }, delay)
    return () => { window.clearTimeout(timer) }
  }, [dispatch, state])

  /** What "the turn is over" means in the active input mode. */
  const autoStopRef = useRef<() => void>(() => {})
  autoStopRef.current = voice === undefined
    ? () => { dispatch({ type: 'finishSpeaking', transcript: responseRef.current, now: Date.now() }) }
    : releaseToTalk

  // Wait latency and speaking length both tick against the phase entry clock.
  useEffect(() => {
    if (state.phase !== 'waiting' && state.phase !== 'speaking') return
    const enteredAt = state.phaseEnteredAt
    const phase = state.phase
    let autoStopped = false
    const timer = window.setInterval(() => {
      const elapsed = Date.now() - enteredAt
      if (phase === 'waiting') {
        dispatch({ type: 'tickWait', waitTimeMs: elapsed })
        return
      }
      if (elapsed < DRILL_CONSTANTS.MAX_SPEAKING_MS) {
        dispatch({ type: 'tickSpeaking', speakingTimeMs: elapsed })
        return
      }
      if (autoStopped) return
      autoStopped = true
      dispatch({ type: 'tickSpeaking', speakingTimeMs: DRILL_CONSTANTS.MAX_SPEAKING_MS })
      autoStopRef.current()
    }, TIMER_TICK_MS)
    return () => { window.clearInterval(timer) }
  }, [dispatch, state.phase, state.phaseEnteredAt])

  // A follow-up recording stops by itself at its cap and transcribes the take.
  useEffect(() => {
    if (state.phase !== 'follow_up_recording') return
    const enteredAt = state.phaseEnteredAt
    const timer = window.setInterval(() => {
      if (Date.now() - enteredAt < DRILL_CONSTANTS.MAX_FOLLOWUP_MS) return
      window.clearInterval(timer)
      releaseFollowUp()
    }, TIMER_TICK_MS)
    return () => { window.clearInterval(timer) }
  }, [releaseFollowUp, state.phase, state.phaseEnteredAt])

  // Keyboard mode starts typing the moment the response clock opens; the voice
  // transcript deliberately leaves focus on the drill so Space submits at once.
  useEffect(() => {
    if (state.phase !== 'speaking' || voiceMode) return
    textareaRef.current?.focus()
  }, [state.phase, voiceMode])

  useEffect(() => {
    if (state.phase !== 'editing') return
    responseRef.current = state.transcript
    setResponse(state.transcript)
    focusDrill()
  }, [focusDrill, state.phase, state.transcript])

  // The review turns the phase: a failed evaluation freezes the attempt, a
  // completed one opens the follow-up loop, and a retry re-opens the stream panel.
  useEffect(() => {
    if (review === undefined) return
    if (review.status === 'failed') dispatch({ type: 'evaluationFailed', now: Date.now() })
    else if (review.status === 'completed' && state.phase === 'evaluating') {
      dispatch({ type: 'reviewSettled', now: Date.now() })
    } else if (state.phase === 'failed') dispatch({ type: 'evaluationResumed', now: Date.now() })
  }, [dispatch, review, state.phase])

  // One submission per attempt, handed to the injected port.
  useEffect(() => {
    if (state.submission === null || state.submission === submittedRef.current) return
    submittedRef.current = state.submission
    focusDrill()
    onSubmit?.(state.submission)
  }, [focusDrill, onSubmit, state.submission])

  // Comprehension always starts at the top of the card.
  useEffect(() => {
    if (state.phase !== 'comprehending') return
    const pane = paneRef.current
    if (pane !== null) pane.scrollTop = 0
    setSticky(true)
  }, [state.phase])

  // Sticky auto-scroll: the live stream follows its newest content until the
  // reader scrolls away, which hands control back to them.
  useEffect(() => {
    if (state.phase === 'comprehending' || !sticky) return
    const pane = paneRef.current
    if (pane !== null) pane.scrollTop = pane.scrollHeight
  }, [response, state.phase, state.revealedWordCount, sticky])

  const changeWpm = useCallback((next: DrillWpm) => {
    onWpmChange(next)
    dispatch({ type: 'setWpm', wpm: next })
  }, [dispatch, onWpmChange])

  const submit = useCallback(() => {
    dispatch({ type: 'finishSpeaking', transcript: responseRef.current, now: Date.now() })
  }, [dispatch])

  const submitEditing = useCallback(() => {
    dispatch({ type: 'submitEditing', transcript: responseRef.current, now: Date.now() })
  }, [dispatch])

  const retryTranscription = useCallback(() => {
    dispatch({ type: 'beginTranscribing', now: Date.now() })
    pttRef.current.retry()
  }, [dispatch])

  /** Throw away the transcript and the retained recording, then speak again. */
  const rerecord = useCallback(() => {
    pttRef.current.drop()
    setResponse('')
    responseRef.current = ''
    dispatch({ type: 'resumeWaiting', waitTimeMs: stateRef.current.waitTimeMs, now: Date.now() })
    focusDrill()
  }, [dispatch, focusDrill])

  /** Throw away the transcript and the retained recording, then type by hand. */
  const discardRecording = useCallback(() => {
    pttRef.current.drop()
    setResponse('')
    responseRef.current = ''
    dispatch({ type: 'discardTranscript' })
    focusDrill()
  }, [dispatch, focusDrill])

  const primary = useCallback(() => {
    switch (state.phase) {
      case 'comprehending':
        dispatch({ type: 'finishComprehending', now: Date.now() })
        focusDrill()
        return
      case 'revealing':
        if (voiceMode) {
          pressToTalk()
          return
        }
        dispatch({ type: 'interruptReveal', now: Date.now() })
        focusDrill()
        return
      case 'waiting':
        if (voiceMode) {
          pressToTalk()
          return
        }
        {
          const now = Date.now()
          dispatch({ type: 'startSpeaking', waitTimeMs: now - state.phaseEnteredAt, now })
        }
        return
      case 'speaking':
        if (voiceMode) return
        submit()
        return
      case 'editing':
        submitEditing()
        return
      case 'failed':
        onRetry?.()
        focusDrill()
        return
      case 'follow_up_ready':
        if (voiceMode) pressFollowUp()
        else onNavigate(1)
        return
      case 'follow_up_draft':
        sendFollowUp()
        return
      case 'follow_up_recording':
      case 'follow_up_streaming':
        return
      default:
    }
  }, [
    dispatch,
    focusDrill,
    onNavigate,
    onRetry,
    pressFollowUp,
    pressToTalk,
    sendFollowUp,
    state.phase,
    state.phaseEnteredAt,
    submit,
    submitEditing,
    voiceMode,
  ])

  const handleKeyDown = useCallback((event: ReactKeyboardEvent<HTMLElement>) => {
    if (isComposing(event)) return
    if (hasModifier(event)) return
    if (event.repeat) return
    if (isEditableTarget(event.target)) return
    if (hasForegroundModal()) return

    switch (event.key) {
      case ' ':
        // Space is text inside the response box, never a page scroll.
        event.preventDefault()
        switch (state.phase) {
          case 'comprehending':
            primary()
            return
          case 'editing':
            submitEditing()
            return
          case 'speaking':
          case 'transcribing':
          case 'evaluating':
          case 'follow_up_recording':
          case 'follow_up_streaming':
            // Voice finishes on keyup; the keyboard submits with Enter.
            return
          case 'failed':
            primary()
            return
          case 'follow_up_ready':
            primary()
            return
          case 'follow_up_draft':
            sendFollowUp()
            return
          default:
            if (voiceMode) {
              pressToTalk()
              return
            }
            primary()
        }
        return
      case 'Enter':
        if (state.phase !== 'speaking' || voiceMode) return
        event.preventDefault()
        submit()
        return
      case 'Escape':
        if (state.phase === 'transcribing') {
          event.preventDefault()
          cancelTranscription()
          return
        }
        if (state.phase === 'follow_up_recording') {
          event.preventDefault()
          cancelFollowUp()
          return
        }
        if (state.phase === 'follow_up_draft') {
          event.preventDefault()
          clearFollowUpDraft()
        }
        return
      case 'ArrowLeft':
        event.preventDefault()
        if (!isArrowBlocked(state.phase)) onNavigate(-1)
        return
      case 'ArrowRight':
        event.preventDefault()
        if (!isArrowBlocked(state.phase)) onNavigate(1)
        return
      default:
    }
  }, [
    cancelFollowUp,
    cancelTranscription,
    clearFollowUpDraft,
    onNavigate,
    pressFollowUp,
    pressToTalk,
    primary,
    sendFollowUp,
    state.phase,
    submit,
    submitEditing,
    voiceMode,
  ])

  /** Releasing Space ends the recording, mirroring the primary button's release. */
  const handleKeyUp = useCallback((event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key !== ' ' || !voiceMode) return
    if (isComposing(event)) return
    if (stateRef.current.phase === 'follow_up_recording') {
      releaseFollowUp()
      return
    }
    releaseToTalk()
  }, [releaseFollowUp, releaseToTalk, voiceMode])

  const handlePrimaryPointerDown = useCallback((event: ReactPointerEvent<HTMLButtonElement>) => {
    if (!voiceMode) return
    // Keep the press from moving focus off the drill and losing the next shortcut.
    event.preventDefault()
    if (stateRef.current.phase === 'follow_up_ready') {
      // No pointer capture: dragging out of the button is the cancel gesture.
      followUpPointer.current = true
      pressFollowUp()
      return
    }
    followUpPointer.current = false
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      // Pointer capture is best effort; the window release listener is the fallback.
    }
    pressToTalk()
  }, [pressFollowUp, pressToTalk, voiceMode])

  const handlePrimaryPointerUp = useCallback(() => {
    if (!voiceMode) return
    if (stateRef.current.phase === 'follow_up_recording') {
      followUpPointer.current = false
      releaseFollowUp()
      return
    }
    releaseToTalk()
  }, [releaseFollowUp, releaseToTalk, voiceMode])

  /** Dragging out of the primary button cancels a pointer-started follow-up. */
  const handlePrimaryPointerLeave = useCallback(() => {
    if (!followUpPointer.current || stateRef.current.phase !== 'follow_up_recording') return
    followUpPointer.current = false
    cancelFollowUp()
  }, [cancelFollowUp])

  const handleResponseKeyDown = useCallback((event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (isComposing(event)) return
    if (hasForegroundModal()) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.currentTarget.blur()
      containerRef.current?.focus()
      return
    }
    if (event.key !== 'Enter' || event.shiftKey) return
    if (hasModifier(event) || event.repeat) return
    event.preventDefault()
    if (stateRef.current.phase === 'editing') submitEditing()
    else submit()
  }, [submit, submitEditing])

  const handleScroll = useCallback((event: ReactUIEvent<HTMLDivElement>) => {
    const pane = event.currentTarget
    const atBottom = pane.scrollHeight - pane.scrollTop - pane.clientHeight <= STICKY_SLACK_PX
    setSticky(atBottom)
  }, [])

  const backToBottom = useCallback(() => {
    const pane = paneRef.current
    if (pane !== null) pane.scrollTop = pane.scrollHeight
    setSticky(true)
  }, [])

  const timer = timerFace(state.phase, state.waitTimeMs, state.speakingTimeMs)
  const followUpVisible = isFollowUpPhase(state.phase)
  // A settled verdict moves into the follow-up panel, which reads it back from
  // storage instead of keeping the now-finished review stream mounted.
  const reviewing = state.phase === 'evaluating' || state.phase === 'failed'
  const entry = PRIMARY_FACES[state.phase]
  const face = entry === undefined ? undefined : voiceMode ? entry.voice ?? entry : entry
  const revealedPrefix = revealedText(state)
  const cardsVisible = state.phase !== 'comprehending'
  const responseVisible = !followUpVisible && (voiceMode
    ? state.phase === 'editing' || reviewing
    : state.phase === 'speaking' || reviewing)
  const responseDisabled = voiceMode ? state.phase !== 'editing' : state.phase !== 'speaking'
  const frozenWaitVisible = state.phase === 'speaking'
    || state.phase === 'transcribing'
    || state.phase === 'editing'
    || state.phase === 'failed'
    || followUpVisible

  return (
    <section
      ref={containerRef}
      className={styles.workspace}
      data-testid="gd-drill"
      data-phase={state.phase}
      data-input={voiceMode ? 'voice' : 'keyboard'}
      tabIndex={0}
      onKeyDown={handleKeyDown}
      onKeyUp={handleKeyUp}
    >
      <header className={styles.timerBar} data-testid="gd-timer-bar">
        <div className={styles.timerSide}>
          <span className={styles.phaseLabel}>{t(`phase.${state.phase}`)}</span>
          {state.notice === null
            ? null
            : <span className={styles.notice} data-testid="gd-notice">{t(NOTICE_LABELS[state.notice])}</span>}
          {ptt.recording ? <Waveform amplitude={ptt.amplitude} label={t('voice.waveform')} /> : null}
        </div>
        <div className={styles.timerCenter}>
          <span className={styles.timer} data-testid="gd-timer" data-band={timer.band}>
            {t('timer.value', { seconds: formatSeconds(timer.ms) })}
          </span>
          {frozenWaitVisible
            ? (
              <span className={styles.frozenWait} data-testid="gd-frozen-wait">
                {t('timer.waitFrozen', { seconds: formatSeconds(state.waitTimeMs) })}
              </span>
            )
            : null}
        </div>
        <div className={styles.timerSideEnd}>
          <label className={styles.wpm}>
            {t('wpm.label')}
            <select
              className={styles.wpmSelect}
              aria-label={t('wpm.label')}
              value={wpm}
              onChange={(event) => { changeWpm(toDrillWpm(event.target.value)) }}
            >
              {DRILL_WPMS.map(value => (
                <option key={value} value={value}>{t('wpm.option', { wpm: value })}</option>
              ))}
            </select>
          </label>
        </div>
      </header>

      <div className={styles.paneWrap}>
        <div className={styles.pane} ref={paneRef} onScroll={handleScroll} data-testid="gd-scroll">
          <article className={styles.detail} data-testid="gd-detail">
            <header className={styles.detailHeader}>
              <h2 className={styles.detailTitle}>{detail.title}</h2>
              <p className={styles.detailMeta}>
                {stageLabel === undefined ? null : <span>{t('detail.stage')}: {stageLabel}</span>}
              </p>
            </header>

            <section className={styles.section}>
              <h3 className={styles.sectionTitle}>{t('detail.background')}</h3>
              <p className={styles.paragraph}>{detail.background}</p>
            </section>

            <section className={styles.section}>
              <h3 className={styles.sectionTitle}>{t('detail.priorTurns')}</h3>
              {detail.priorTurns.length === 0
                ? <p className={styles.muted}>{t('detail.noPriorTurns')}</p>
                : (
                  <ul className={styles.turns}>
                    {detail.priorTurns.map((turn, index) => (
                      <li key={`${turn.speaker}-${String(index)}`} className={styles.turn}>
                        <span className={styles.speaker}>{turn.speaker}</span>
                        <span className={styles.turnText}>{turn.text}</span>
                      </li>
                    ))}
                  </ul>
                )}
            </section>

            {isLatestTurnVisible(state)
              ? (
                <section className={styles.section}>
                  <h3 className={styles.sectionTitle}>
                    {t('detail.latestTurn')}
                    {state.interruptedEarly
                      ? <span className={styles.interrupted} data-testid="gd-interrupted">{t('reveal.interrupted')}</span>
                      : null}
                  </h3>
                  <div className={styles.latestTurn}>
                    <span className={styles.speaker}>{detail.latestTurn.speaker}</span>
                    <p className={styles.turnText} data-testid="gd-latest-turn">{revealedPrefix}</p>
                  </div>
                </section>
              )
              : null}

            {cardsVisible ? <SpeakingCardDrawer cards={detail.speakingCards} t={t} /> : null}

            {state.phase === 'transcribing'
              ? <p className={styles.muted} data-testid="gd-transcribing">{t('voice.transcribing')}</p>
              : null}

            {reviewing ? <AttemptReviewPanel review={review} t={t} onRetry={onRetry} /> : null}

            {isFollowUpPhase(state.phase)
              ? (
                <FollowUpPanel
                  t={t}
                  detail={followUp.detail}
                  missing={followUp.missing}
                  error={followUp.error}
                  messages={followUp.messages}
                  phase={state.phase}
                  draft={state.followUpDraft}
                  reply={state.followUpReply}
                  notice={state.followUpError}
                  savingNote={followUp.savingNote}
                  onDraftChange={text => { dispatch({ type: 'setFollowUpDraft', text }) }}
                  onOpenDraft={() => {
                    dispatch({ type: 'openFollowUpDraft', now: Date.now() })
                    focusDrill()
                  }}
                  onSend={sendFollowUp}
                  onClearDraft={clearFollowUpDraft}
                  onSaveNote={note => { void followUp.saveNote(note) }}
                  onRedrill={redrill}
                />
              )
              : null}

            {responseVisible
              ? (
                <section className={styles.section}>
                  <label className={styles.sectionTitle} htmlFor={responseId}>{t('response.label')}</label>
                  <textarea
                    id={responseId}
                    ref={textareaRef}
                    className={styles.responseBox}
                    data-testid="gd-response"
                    rows={3}
                    value={response}
                    disabled={responseDisabled}
                    placeholder={t('response.placeholder')}
                    onChange={(event) => {
                      setResponse(event.target.value)
                      responseRef.current = event.target.value
                    }}
                    onKeyDown={handleResponseKeyDown}
                  />
                  {state.phase === 'editing'
                    ? (
                      <div className={styles.voiceActions} data-testid="gd-voice-actions">
                        {state.transcriptError === null
                          ? null
                          : (
                            <p className={styles.voiceError} data-testid="gd-transcript-error" role="alert">
                              {state.transcriptError}
                            </p>
                          )}
                        {ptt.retained
                          ? <span className={styles.retained}>{t('voice.retained')}</span>
                          : null}
                        {ptt.retained
                          ? (
                            <button type="button" className={styles.secondary} onClick={retryTranscription}>
                              {t('voice.retryTranscription')}
                            </button>
                          )
                          : null}
                        <button type="button" className={styles.secondary} onClick={rerecord}>
                          {t('voice.rerecord')}
                        </button>
                        <button type="button" className={styles.secondary} onClick={discardRecording}>
                          {t('voice.discardRecording')}
                        </button>
                      </div>
                    )
                    : null}
                </section>
              )
              : null}
          </article>
        </div>

        {sticky
          ? null
          : (
            <button type="button" className={styles.backToBottom} onClick={backToBottom}>
              {t('scroll.backToBottom')}
            </button>
          )}
      </div>

      <footer className={styles.dock} data-testid="gd-dock">
        <div className={styles.dockSide}>
          <button
            type="button"
            className={styles.nav}
            disabled={isArrowBlocked(state.phase)}
            onClick={() => { onNavigate(-1) }}
          >
            {t('dock.previous')}<kbd className={styles.kbd}>←</kbd>
          </button>
          {state.phase === 'revealing'
            ? (
              <button
                type="button"
                className={styles.secondary}
                data-testid="gd-skip-reveal"
                onClick={() => {
                  dispatch({ type: 'skipReveal', now: Date.now() })
                  focusDrill()
                }}
              >
                {t('reveal.skip')}
              </button>
            )
            : null}
        </div>
        <div className={styles.dockCenter}>
          <button
            type="button"
            className={styles.primary}
            data-testid="gd-primary"
            disabled={face === undefined || face.disabled === true}
            onPointerDown={handlePrimaryPointerDown}
            onPointerUp={handlePrimaryPointerUp}
            onPointerCancel={handlePrimaryPointerUp}
            onPointerOut={(event) => {
              const next = event.relatedTarget
              if (next instanceof Node && event.currentTarget.contains(next)) return
              handlePrimaryPointerLeave()
            }}
            onClick={() => {
              if (
                !voiceMode
                || state.phase === 'comprehending'
                || state.phase === 'editing'
                || state.phase === 'failed'
                || state.phase === 'follow_up_draft'
              ) {
                primary()
                return
              }
              focusDrill()
            }}
          >
            {face === undefined ? t('dock.submitted') : t(face.label)}
            {face?.key === undefined ? null : <kbd className={styles.kbd}>{face.key}</kbd>}
          </button>
        </div>
        <div className={styles.dockSideEnd}>
          <button
            type="button"
            className={styles.nav}
            disabled={isArrowBlocked(state.phase)}
            onClick={() => { onNavigate(1) }}
          >
            {t('dock.next')}<kbd className={styles.kbd}>→</kbd>
          </button>
        </div>
      </footer>
    </section>
  )
}
