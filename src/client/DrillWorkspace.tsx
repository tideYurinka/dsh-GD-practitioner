/**
 * Three-zone drill workspace for one Scenario Card: the fixed timer bar, the
 * independently scrolling content pane with Agent-style sticky auto-scroll,
 * and the fixed-coordinate action dock. The scenario id is the React key, so a
 * card switch remounts this workspace and resets every drill-local timer.
 *
 * Voice input is Push-to-Talk: holding Space or the primary button records,
 * releasing freezes the speaking measurement and transcribes without letting
 * ASR latency enter the timer.
 */
import { useEffect, useReducer, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent, ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { ATTEMPT_FAILURE_REASONS } from '../attempt/model'
import type { ScenarioDetail, SpeakingCardView } from '../deck/view'
import type { SpeechProviderId } from '@deepseek-ai/dsh-experimental-speech-to-text/types'
import type { GdPracticeApi } from './api'
import type { AttemptView } from './attempt-review'
import { AudioCaptureError, audioBase64, type AudioCapturePort, type AudioRecorder } from './audio'
import {
  DRILL_CONSTANTS,
  createDrillState,
  drillReducer,
  formatSpeaking,
  formatWait,
  isArrowBlocked,
  revealedText,
  revealDelayMs,
  speakingTone,
  waitTone,
  waveLevelOf,
  type DrillSubmission,
} from './drill'
import { FollowUpPanel } from './FollowUpPanel'
import { useFollowUp, useFollowUpPress } from './follow-up'
import { NS, type ViewKey } from './locale'
import { messageOf } from './message'
import type { RevealWpm } from './preferences'
import { ReviewMarkdown } from './review'
import type { SpeechPort } from './speech'
import styles from './ScenarioDrillView.module.css'

/** Distance from the bottom that still counts as "following" the stream. */
const NEAR_BOTTOM_PX = 48
/** Waveform sampling cadence while the microphone is live. */
const WAVE_INTERVAL_MS = 80

/** Voice ports and provider the view selected for this deck card. */
export interface DrillVoice {
  audio: AudioCapturePort
  speech: SpeechPort
  providerId?: SpeechProviderId
  /** Host-declared recording cap; defaults to the drill's own 120s limit. */
  maxDurationSeconds?: number
}

/** Host failure codes with a human sentence, keyed by `failureReason`. */
const FAILURE_KEYS: Record<string, ViewKey> = {
  [ATTEMPT_FAILURE_REASONS.hostRestarted]: 'review.reason.hostRestarted',
  [ATTEMPT_FAILURE_REASONS.coachError]: 'review.reason.coachError',
  [ATTEMPT_FAILURE_REASONS.deleted]: 'review.reason.deleted',
}

export interface DrillWorkspaceProps {
  api: GdPracticeApi
  deckId: string
  detail: ScenarioDetail
  /** Deck language hint passed to every formal transcription request. */
  cardLanguage: string
  wpm: RevealWpm
  canPrevious: boolean
  canNext: boolean
  /** Present only while the view is in voice mode; absent means pure keyboard. */
  voice?: DrillVoice
  attempt?: AttemptView
  onSubmitAttempt?: (submission: DrillSubmission) => void
  onRetry?: () => void
  onNavigate: (direction: -1 | 1) => void
  onVoiceFailure?: (reason: 'permission' | 'unavailable') => void
  t: PropsLocale<typeof NS>['t']
}

export function DrillWorkspace({
  api,
  deckId,
  detail,
  cardLanguage,
  wpm,
  canPrevious,
  canNext,
  voice,
  attempt,
  onSubmitAttempt,
  onRetry,
  onNavigate,
  onVoiceFailure,
  t,
}: DrillWorkspaceProps): ReactNode {
  const [state, dispatch] = useReducer(drillReducer, {
    deckId,
    scenarioId: detail.scenario.id,
    latestTurnText: detail.latestTurn.text,
  }, createDrillState)
  const words = state.words
  const voiceMode = voice !== undefined
  // The follow-up surface activates only once Turn 1 is scored and locked.
  const followUp = useFollowUp({
    api,
    attemptId: attempt?.attemptId,
    enabled: attempt?.status === 'completed',
    voice,
    t,
  })
  const followUpPress = useFollowUpPress(followUp, () => { onNavigate(1) })
  const inFollowUp = state.phase === 'follow_up_ready'

  const containerRef = useRef<HTMLElement | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const responseRef = useRef<HTMLTextAreaElement | null>(null)
  const primaryRef = useRef<HTMLButtonElement | null>(null)
  const comprehensionStartedAt = useRef(0)
  const waitStartedAt = useRef(0)
  const speakingStartedAt = useRef(0)
  const shouldAutoScroll = useRef(true)
  const reportedSubmission = useRef<DrillSubmission | undefined>(undefined)
  const mounted = useRef(false)
  const [showBackToBottom, setShowBackToBottom] = useState(false)

  const stateRef = useRef(state)
  stateRef.current = state

  const pttActive = useRef(false)
  const startedDuringReveal = useRef(false)
  const activeVoice = useRef<DrillVoice | undefined>(undefined)
  const pttStartedAt = useRef(0)
  const pttTimer = useRef<number | undefined>(undefined)
  const captureRef = useRef<AudioRecorder | undefined>(undefined)
  const captureGeneration = useRef(0)
  const transcribeAbort = useRef<AbortController | undefined>(undefined)
  const transcribeGeneration = useRef(0)
  const recordingRef = useRef(false)
  const aliveRef = useRef(true)
  const finishVoiceRef = useRef<() => void>(() => undefined)

  const [recording, setRecording] = useState(false)
  const [waveLevel, setWaveLevel] = useState(0)
  const [voiceHint, setVoiceHint] = useState<string | undefined>()

  const clearPttTimer = (): void => {
    if (pttTimer.current !== undefined) {
      window.clearTimeout(pttTimer.current)
      pttTimer.current = undefined
    }
  }

  /** Detach the recorder and clear the waveform UI, leaving stop/dispose to the caller. */
  const detachCapture = (): AudioRecorder | undefined => {
    const recorder = captureRef.current
    captureRef.current = undefined
    recordingRef.current = false
    setRecording(false)
    setWaveLevel(0)
    return recorder
  }

  /** Drop a voice turn that will never produce audio. */
  const abandonVoiceTurn = (): void => {
    if (stateRef.current.phase !== 'speaking') return
    dispatch(startedDuringReveal.current
      ? { type: 'RESUME_REVEAL', now: Date.now() }
      : { type: 'CANCEL_TURN' })
  }

  /** A hold abandoned mid-flight: release the microphone without transcribing. */
  const cancelPushToTalk = (): void => {
    if (!pttActive.current) return
    pttActive.current = false
    clearPttTimer()
    captureGeneration.current++
    detachCapture()?.dispose()
    abandonVoiceTurn()
  }

  const startCapture = async (): Promise<void> => {
    const port = activeVoice.current
    if (port === undefined) return
    const generation = ++captureGeneration.current
    recordingRef.current = true
    setRecording(true)
    try {
      const recorder = await port.audio.start()
      if (!aliveRef.current || generation !== captureGeneration.current || !pttActive.current) {
        recorder.dispose()
        return
      }
      captureRef.current = recorder
    } catch (error) {
      if (generation !== captureGeneration.current) return
      captureGeneration.current++
      detachCapture()
      pttActive.current = false
      clearPttTimer()
      setVoiceHint(t('voice.captureFailed'))
      onVoiceFailure?.(error instanceof AudioCaptureError && error.kind === 'permission'
        ? 'permission'
        : 'unavailable')
      abandonVoiceTurn()
    }
  }

  const beginPushToTalk = (): void => {
    if (voice === undefined || pttActive.current) return
    const current = stateRef.current
    if (current.phase !== 'waiting' && current.phase !== 'revealing') return
    const now = Date.now()
    if (current.phase === 'revealing'
      && now - current.revealEnteredAt < DRILL_CONSTANTS.DEBOUNCE_REVEAL_MS) return
    setVoiceHint(undefined)
    activeVoice.current = voice
    startedDuringReveal.current = current.phase === 'revealing'
    pttActive.current = true
    pttStartedAt.current = now
    void startCapture()
    if (current.phase === 'revealing') {
      dispatch({ type: 'INTERRUPT_REVEAL', now, startedAt: now, inputMode: 'voice' })
      return
    }
    // Keep the wait timer untouched during the accidental-tap window; only a
    // real hold freezes the wait at the moment the user pressed.
    pttTimer.current = window.setTimeout(() => {
      pttTimer.current = undefined
      if (!pttActive.current) return
      dispatch({
        type: 'START_SPEAKING',
        waitTimeMs: Math.max(0, pttStartedAt.current - waitStartedAt.current),
        startedAt: pttStartedAt.current,
        inputMode: 'voice',
      })
    }, DRILL_CONSTANTS.MIN_PTT_SPEAK_MS)
  }

  const runTranscription = async (audio: Uint8Array): Promise<void> => {
    const port = activeVoice.current?.speech
    if (port === undefined || !aliveRef.current) return
    const controller = new AbortController()
    transcribeAbort.current?.abort()
    transcribeAbort.current = controller
    const generation = ++transcribeGeneration.current
    try {
      const providerId = activeVoice.current?.providerId
      const transcript = await port.transcribe({
        audioBase64: audioBase64(audio),
        ...providerId === undefined ? {} : { providerId },
        language: cardLanguage,
      }, controller.signal)
      if (generation !== transcribeGeneration.current || controller.signal.aborted) return
      dispatch({ type: 'TRANSCRIPTION_DONE', text: transcript.text })
    } catch (error) {
      if (generation !== transcribeGeneration.current || controller.signal.aborted) return
      dispatch({ type: 'TRANSCRIPTION_FAILED', message: messageOf(error) })
    } finally {
      if (transcribeAbort.current === controller) transcribeAbort.current = undefined
    }
  }

  const finishPushToTalk = (): void => {
    if (!pttActive.current) return
    pttActive.current = false
    clearPttTimer()
    const now = Date.now()
    const pressedAt = pttStartedAt.current
    const limitMs = Math.min(
      DRILL_CONSTANTS.MAX_SPEAKING_MS,
      (activeVoice.current?.maxDurationSeconds ?? 120) * 1000,
    )
    const duration = Math.min(Math.max(0, now - pressedAt), limitMs)
    const currentPhase = stateRef.current.phase
    const recorder = detachCapture()

    if (duration < DRILL_CONSTANTS.MIN_PTT_SPEAK_MS) {
      captureGeneration.current++
      recorder?.dispose()
      setVoiceHint(t('voice.holdLonger'))
      abandonVoiceTurn()
      return
    }
    if (recorder === undefined) {
      setVoiceHint(t('voice.captureFailed'))
      abandonVoiceTurn()
      return
    }
    if (currentPhase === 'waiting') {
      dispatch({
        type: 'START_SPEAKING',
        waitTimeMs: Math.max(0, pressedAt - waitStartedAt.current),
        startedAt: pressedAt,
        inputMode: 'voice',
      })
    }
    void (async () => {
      try {
        const audio = await recorder.stop(activeVoice.current?.maxDurationSeconds)
        if (!aliveRef.current || stateRef.current.phase !== 'speaking') return
        dispatch({ type: 'END_SPEAKING', speakingTimeMs: duration, audio })
        await runTranscription(audio)
      } catch {
        setVoiceHint(t('voice.captureFailed'))
        abandonVoiceTurn()
      }
    })()
  }
  finishVoiceRef.current = finishPushToTalk

  const cancelTranscription = (): void => {
    transcribeGeneration.current++
    transcribeAbort.current?.abort()
    transcribeAbort.current = undefined
    dispatch({ type: 'CANCEL_TRANSCRIBING' })
  }

  const retryTranscription = (): void => {
    const audio = stateRef.current.audio
    if (audio === undefined) return
    dispatch({ type: 'RETRY_TRANSCRIPTION' })
    // The clicked button unmounts with the phase change; keep the container
    // focused so Esc still reaches the drill shortcuts during the retry.
    containerRef.current?.focus({ preventScroll: true })
    void runTranscription(audio)
  }

  const rerecord = (): void => {
    dispatch({ type: 'RERECORD' })
    containerRef.current?.focus({ preventScroll: true })
  }

  /** Release every capture/transcription resource without dispatching after unmount. */
  const releaseVoice = (): void => {
    captureGeneration.current++
    clearPttTimer()
    pttActive.current = false
    detachCapture()?.dispose()
    transcribeGeneration.current++
    transcribeAbort.current?.abort()
    transcribeAbort.current = undefined
  }

  const abortActiveVoice = (): void => {
    const phase = stateRef.current.phase
    releaseVoice()
    if (phase === 'speaking') {
      setVoiceHint(t('voice.cancelled'))
      dispatch({ type: 'CANCEL_TURN' })
      return
    }
    if (phase === 'transcribing') {
      setVoiceHint(t('voice.cancelled'))
      dispatch({ type: 'CANCEL_TRANSCRIBING' })
    }
  }

  useEffect(() => {
    comprehensionStartedAt.current = Date.now()
    containerRef.current?.focus({ preventScroll: true })
  }, [])

  useEffect(() => {
    aliveRef.current = true
    const onBlur = (): void => { abortActiveVoice() }
    const onVisibility = (): void => {
      if (document.visibilityState === 'hidden') abortActiveVoice()
    }
    window.addEventListener('blur', onBlur)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      aliveRef.current = false
      window.removeEventListener('blur', onBlur)
      document.removeEventListener('visibilitychange', onVisibility)
      releaseVoice()
    }
    // The handler reads only refs and stable dispatcher/t, so one registration
    // covers the workspace lifetime.
  }, [])

  useEffect(() => {
    if (!recording) {
      setWaveLevel(0)
      return
    }
    const timer = window.setInterval(() => {
      setWaveLevel(waveLevelOf(captureRef.current?.amplitude() ?? 0))
    }, WAVE_INTERVAL_MS)
    return () => { window.clearInterval(timer) }
  }, [recording])

  useEffect(() => {
    if (state.phase !== 'revealing') return
    const timer = window.setTimeout(() => {
      dispatch({ type: 'ADVANCE_REVEAL' })
    }, revealDelayMs(words[state.revealedWordCount - 1], wpm))
    return () => { window.clearTimeout(timer) }
  }, [state.phase, state.revealedWordCount, wpm, words])

  useEffect(() => {
    if (state.phase !== 'waiting') return
    waitStartedAt.current = Date.now()
    const timer = window.setInterval(() => {
      dispatch({ type: 'TICK_WAIT', waitTimeMs: Math.max(0, Date.now() - waitStartedAt.current) })
    }, 100)
    return () => { window.clearInterval(timer) }
  }, [state.phase])

  useEffect(() => {
    if (state.phase !== 'speaking') return
    const started = state.speakingStartedAt === 0 ? Date.now() : state.speakingStartedAt
    speakingStartedAt.current = started
    const limitMs = Math.min(
      DRILL_CONSTANTS.MAX_SPEAKING_MS,
      (voice?.maxDurationSeconds ?? 120) * 1000,
    )
    const timer = window.setInterval(() => {
      const elapsed = Math.max(0, Date.now() - started)
      if (elapsed >= limitMs) {
        window.clearInterval(timer)
        if (state.inputMode === 'voice') {
          finishVoiceRef.current()
          return
        }
        dispatch({ type: 'TICK_SPEAKING', speakingTimeMs: DRILL_CONSTANTS.MAX_SPEAKING_MS })
        return
      }
      dispatch({ type: 'TICK_SPEAKING', speakingTimeMs: elapsed })
    }, 100)
    return () => { window.clearInterval(timer) }
  }, [state.phase, state.speakingStartedAt, state.inputMode, voice?.maxDurationSeconds])

  useEffect(() => {
    if (state.phase === 'speaking' && state.inputMode === 'text') {
      responseRef.current?.focus({ preventScroll: true })
    } else if (state.phase === 'editing') {
      // Editing starts unfocused so a single Space submits the transcript.
      containerRef.current?.focus({ preventScroll: true })
    }
  }, [state.phase, state.inputMode])

  useEffect(() => {
    if (state.submission === undefined) return
    containerRef.current?.focus({ preventScroll: true })
  }, [state.submission])

  useEffect(() => {
    const submission = state.submission
    if (submission === undefined || reportedSubmission.current === submission) return
    reportedSubmission.current = submission
    onSubmitAttempt?.(submission)
  }, [state.submission, onSubmitAttempt])

  // The Host owns the attempt's fate; the loop only mirrors it so the dock and
  // the timer keep reporting the same frozen turn.
  useEffect(() => {
    if (attempt === undefined) return
    if (attempt.status === 'failed' && state.phase === 'evaluating') dispatch({ type: 'ATTEMPT_FAILED' })
    if (attempt.status === 'submitting' && state.phase === 'failed') dispatch({ type: 'ATTEMPT_RETRY_STARTED' })
    if (attempt.status === 'completed' && state.phase === 'evaluating') dispatch({ type: 'ATTEMPT_COMPLETED' })
  }, [attempt?.status, state.phase])

  // A transcribed follow-up draft must stay unfocused so Space sends it.
  useEffect(() => {
    if (followUp.phase === 'draft') containerRef.current?.focus({ preventScroll: true })
  }, [followUp.phase])

  const contentKey = [
    state.phase,
    state.revealedWordCount,
    state.drawerOpen ? 'open' : 'closed',
    state.openScriptCardIds.join(','),
    state.openSourceIds.join(','),
    state.submission === undefined ? '' : 'submitted',
  ].join('|')

  useEffect(() => {
    if (!mounted.current) {
      mounted.current = true
      return
    }
    const pane = scrollRef.current
    if (pane === null) return
    if (shouldAutoScroll.current) {
      pane.scrollTop = pane.scrollHeight
      setShowBackToBottom(false)
      return
    }
    setShowBackToBottom(pane.scrollHeight - pane.scrollTop - pane.clientHeight > NEAR_BOTTOM_PX)
  }, [contentKey])

  const handleScroll = (): void => {
    const pane = scrollRef.current
    if (pane === null) return
    const distance = pane.scrollHeight - pane.scrollTop - pane.clientHeight
    shouldAutoScroll.current = distance <= NEAR_BOTTOM_PX
    setShowBackToBottom(!shouldAutoScroll.current && pane.scrollHeight > pane.clientHeight)
  }

  const backToBottom = (): void => {
    const pane = scrollRef.current
    if (pane !== null) pane.scrollTop = pane.scrollHeight
    shouldAutoScroll.current = true
    setShowBackToBottom(false)
    containerRef.current?.focus({ preventScroll: true })
  }

  const finishComprehension = (): void => {
    const now = Date.now()
    dispatch({
      type: 'FINISH_COMPREHENDING',
      now,
      comprehensionTimeMs: Math.max(0, now - comprehensionStartedAt.current),
    })
  }

  const startSpeaking = (): void => {
    const now = Date.now()
    dispatch({
      type: 'START_SPEAKING',
      waitTimeMs: Math.max(0, now - waitStartedAt.current),
      startedAt: now,
      inputMode: 'text',
    })
  }

  const interruptReveal = (): void => {
    const now = Date.now()
    dispatch({ type: 'INTERRUPT_REVEAL', now, startedAt: now, inputMode: 'text' })
  }

  const submit = (): void => {
    if (state.phase === 'editing' || (state.phase === 'speaking' && state.inputMode === 'text')) {
      if (state.draft.trim() === '') {
        responseRef.current?.focus({ preventScroll: true })
        return
      }
      const speakingTimeMs = state.phase === 'editing'
        ? state.speakingTimeMs
        : Math.max(0, Date.now() - speakingStartedAt.current)
      dispatch({ type: 'SUBMIT', speakingTimeMs })
      return
    }
    responseRef.current?.focus({ preventScroll: true })
  }

  const primary = ((): { label: string; run: (() => void) | undefined } => {
    switch (state.phase) {
      case 'comprehending': return { label: t('action.finishComprehension'), run: finishComprehension }
      case 'revealing':
        return voiceMode
          ? { label: t('action.holdInterrupt'), run: undefined }
          : { label: t('action.jumpIn'), run: interruptReveal }
      case 'waiting':
        return voiceMode
          ? { label: t('action.holdToSpeak'), run: undefined }
          : { label: t('action.startSpeaking'), run: startSpeaking }
      case 'speaking':
        return state.inputMode === 'voice'
          ? { label: t('action.releaseToFinish'), run: finishPushToTalk }
          : { label: t('action.submit'), run: submit }
      case 'transcribing': return { label: t('action.transcribing'), run: undefined }
      case 'editing': return { label: t('action.submit'), run: submit }
      // A deleted attempt has nothing left to retry; the dock keeps its fixed
      // slot so the other states never shift.
      case 'failed':
        return onRetry === undefined
          ? { label: t('action.deleted'), run: undefined }
          : { label: t('action.retryReview'), run: onRetry }
      case 'follow_up_ready':
        return { label: t('action.holdToAsk'), run: () => { followUp.startQuestion() } }
      default: return { label: t('action.submitted'), run: undefined }
    }
  })()

  const isEditableTarget = (target: EventTarget | null): boolean => {
    if (!(target instanceof HTMLElement)) return false
    return target.tagName === 'INPUT'
      || target.tagName === 'TEXTAREA'
      || target.tagName === 'SELECT'
      || target.isContentEditable
  }

  const hasForegroundModal = (): boolean => {
    for (const dialog of document.querySelectorAll('[role="dialog"][aria-modal="true"]')) {
      if (dialog.getAttribute('aria-hidden') === 'true' || dialog.hasAttribute('hidden')) continue
      return true
    }
    return false
  }

  const handleViewKeyDown = (event: ReactKeyboardEvent<HTMLElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.ctrlKey || event.metaKey || event.altKey) return
    if (isEditableTarget(event.target)) return
    if (hasForegroundModal()) return
    if (event.repeat) return

    if (inFollowUp) {
      // Short Space walks on, long Space records the question; Escape cancels.
      followUpPress.onKeyDown(event)
      return
    }

    if (event.key === 'Escape') {
      if (state.phase === 'transcribing') {
        event.preventDefault()
        cancelTranscription()
      }
      return
    }

    const space = event.key === ' ' || event.code === 'Space'
    if (space) {
      const target = event.target
      const otherControlFocused = target instanceof HTMLElement
        && target.tagName === 'BUTTON'
        && target !== primaryRef.current
      if (otherControlFocused) return
      event.preventDefault()
      if (state.phase === 'failed') {
        primary.run?.()
        return
      }
      if (voiceMode) {
        if (state.phase === 'waiting' || state.phase === 'revealing') beginPushToTalk()
        else if (state.phase === 'editing') submit()
        return
      }
      if (state.phase !== 'speaking') primary.run?.()
      return
    }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      if (isArrowBlocked(state.phase)) return
      event.preventDefault()
      onNavigate(event.key === 'ArrowLeft' ? -1 : 1)
    }
  }

  const handleViewKeyUp = (event: ReactKeyboardEvent<HTMLElement>): void => {
    if (event.nativeEvent.isComposing) return
    if (event.key !== ' ' && event.code !== 'Space') return
    if (stateRef.current.phase === 'follow_up_ready') {
      followUpPress.onKeyUp(event)
      return
    }
    if (pttActive.current) finishPushToTalk()
  }

  const handlePrimaryPointerDown = (event: ReactPointerEvent<HTMLButtonElement>): void => {
    if (inFollowUp) {
      event.preventDefault()
      followUpPress.onPointerDown()
      return
    }
    if (!voiceMode) return
    if (state.phase !== 'waiting' && state.phase !== 'revealing') return
    event.preventDefault()
    beginPushToTalk()
  }

  const handlePrimaryPointerUp = (): void => {
    if (inFollowUp) {
      followUpPress.onPointerUp()
      return
    }
    if (!pttActive.current) return
    finishPushToTalk()
  }

  /**
   * A hold that leaves the button is abandoned, not transcribed. A mouse release
   * outside the button never reaches `pointerup`, so the formal PTT has to end
   * here as well; touch keeps an implicit capture and never fires this mid-hold.
   */
  const handlePrimaryPointerOut = (event: ReactPointerEvent<HTMLButtonElement>): void => {
    if (inFollowUp) {
      if (followUp.phase === 'recording') followUp.cancel()
      return
    }
    if (event.pointerType === 'touch') return
    cancelPushToTalk()
  }

  const handlePrimaryClick = (): void => {
    // Pointer holds own the voice start/stop and the follow-up press; a
    // synthetic click only drives keyboard-mode actions and the editing submit.
    if (inFollowUp) return
    if (voiceMode && (state.phase === 'waiting' || state.phase === 'revealing')) return
    primary.run?.()
  }

  const handleResponseKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.currentTarget.blur()
      containerRef.current?.focus({ preventScroll: true })
      return
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault()
      submit()
    }
  }

  const timed = state.phase === 'speaking'
    || state.phase === 'transcribing'
    || state.phase === 'editing'
    || state.phase === 'evaluating'
    || state.phase === 'failed'
    || inFollowUp
  const timerValue = state.phase === 'waiting'
    ? formatWait(state.waitTimeMs)
    : timed ? formatSpeaking(state.speakingTimeMs) : '0.0s'
  const tone = state.phase === 'waiting'
    ? waitTone(state.waitTimeMs)
    : timed ? speakingTone(state.speakingTimeMs) : 'neutral'
  const timerLabel = state.phase === 'waiting'
    ? t('timer.wait')
    : timed ? t('timer.speaking') : t('timer.idle')
  const arrowsBlocked = isArrowBlocked(state.phase)
  const waveLive = recording && (state.phase === 'speaking' || state.phase === 'waiting' || state.phase === 'revealing')
  const showWave = waveLive || (state.inputMode === 'voice' && state.phase === 'transcribing')
  const primaryDisabled = state.phase === 'transcribing' || state.phase === 'evaluating'
    || (state.phase === 'failed' && onRetry === undefined)

  return (
    <section
      ref={(element) => { containerRef.current = element }}
      className={styles.drill}
      data-testid="gd-drill"
      data-phase={state.phase}
      data-input={state.inputMode}
      aria-label={detail.scenario.title}
      tabIndex={0}
      onKeyDown={handleViewKeyDown}
      onKeyUp={handleViewKeyUp}
    >
      <header className={styles.timerBar}>
        <div className={styles.timer} data-testid="gd-timer" data-tone={tone} aria-label={timerLabel}>
          {timerValue}
        </div>
        <div className={styles.timerAside}>
          {showWave
            ? (
              <div
                className={styles.waveform}
                data-testid="gd-waveform"
                data-level={waveLevel}
                data-live={waveLive ? 'true' : 'false'}
                aria-hidden="true"
              >
                {Array.from({ length: 5 }, (_value, index) => (
                  <span
                    key={index}
                    className={styles.waveBar}
                    style={{ height: `${18 + Math.max(0, waveLevel - Math.abs(2 - index) * 2) * 10}%` }}
                  />
                ))}
              </div>
            )
            : null}
          {voiceHint !== undefined
            ? <span className={styles.voiceHint} data-testid="gd-voice-hint" role="status">{voiceHint}</span>
            : null}
          {timed
            ? (
              <span
                className={styles.frozenWait}
                data-testid="gd-frozen-wait"
                data-tone={waitTone(state.waitTimeMs)}
              >
                {t('timer.frozenWait', { value: formatWait(state.waitTimeMs) })}
              </span>
            )
            : null}
        </div>
      </header>

      <div className={styles.scrollWrap}>
        <div className={styles.scrollPane} ref={scrollRef} data-testid="gd-scroll" onScroll={handleScroll}>
          <article className={styles.drillContent}>
            <header className={styles.drillHeader}>
              <h2 className={styles.drillTitle}>{detail.scenario.title}</h2>
              <p className={styles.drillMeta}>
                <span>{t('detail.stage')}: {detail.stageLabel}</span>
                <span>{t('detail.likelihood', { value: detail.scenario.likelihood })}</span>
              </p>
            </header>

            <section className={styles.section}>
              <h3 className={styles.sectionTitle}>{t('detail.background')}</h3>
              <p className={styles.paragraph}>{detail.background}</p>
            </section>

            {detail.priorTurns.length > 0
              ? (
                <section className={styles.section}>
                  <h3 className={styles.sectionTitle}>{t('detail.priorTurns')}</h3>
                  <ul className={styles.turnList}>
                    {detail.priorTurns.map((turn, index) => (
                      <li key={`${turn.speaker}:${index}`} className={styles.turn}>
                        <span className={styles.speaker}>{turn.speaker}</span>
                        <span className={styles.turnText}>{turn.text}</span>
                      </li>
                    ))}
                  </ul>
                </section>
              )
              : null}

            {state.phase !== 'comprehending'
              ? (
                <section className={styles.section}>
                  <div className={styles.latestTurnHeader}>
                    <h3 className={styles.sectionTitle}>
                      {t('detail.latestTurn')} · {detail.latestTurn.speaker}
                    </h3>
                    {state.interruptedEarly
                      ? <span className={styles.interruptMark}>{t('drill.interrupted')}</span>
                      : null}
                  </div>
                  <p
                    className={styles.latestTurn}
                    data-testid="gd-latest-text"
                    data-interrupted={state.interruptedEarly ? 'true' : 'false'}
                  >
                    {revealedText(state)}
                  </p>
                </section>
              )
              : null}

            {state.phase !== 'comprehending' ? (
              <section className={styles.section}>
                <button
                  type="button"
                  className={styles.drawerToggle}
                  aria-expanded={state.drawerOpen}
                  onClick={() => { dispatch({ type: 'TOGGLE_DRAWER' }) }}
                >
                  {t('cards.title', { count: detail.speakingCards.length })}
                </button>
                {state.drawerOpen
                  ? (
                    <ul className={styles.cardList}>
                      {detail.speakingCards.map(card => (
                        <SpeakingCardItem
                          key={card.id}
                          card={card}
                          a4Title={detail.a4Title}
                          openScript={state.openScriptCardIds.includes(card.id)}
                          openSourceIds={state.openSourceIds}
                          onToggleScript={() => { dispatch({ type: 'TOGGLE_SCRIPT', cardId: card.id }) }}
                          onToggleSource={(sourceId) => { dispatch({ type: 'TOGGLE_SOURCE', sourceId }) }}
                          t={t}
                        />
                      ))}
                    </ul>
                  )
                  : null}
              </section>
            ) : null}

            {state.phase === 'speaking' && state.inputMode === 'text'
              ? (
                <section className={styles.section}>
                  <h3 className={styles.sectionTitle}>{t('drill.response')}</h3>
                  <textarea
                    ref={responseRef}
                    className={styles.responseInput}
                    aria-label={t('drill.response')}
                    placeholder={t('drill.placeholder')}
                    value={state.draft}
                    onChange={(event) => { dispatch({ type: 'UPDATE_DRAFT', text: event.target.value }) }}
                    onKeyDown={handleResponseKeyDown}
                  />
                  <p className={styles.hint}>{t('drill.submitHint')}</p>
                </section>
              )
              : null}

            {state.phase === 'editing'
              ? (
                <section className={styles.section}>
                  <h3 className={styles.sectionTitle}>{t('drill.response')}</h3>
                  <textarea
                    ref={responseRef}
                    className={styles.responseInput}
                    data-testid="gd-transcript"
                    aria-label={t('drill.response')}
                    placeholder={t('drill.placeholder')}
                    value={state.draft}
                    onChange={(event) => { dispatch({ type: 'UPDATE_DRAFT', text: event.target.value }) }}
                    onKeyDown={handleResponseKeyDown}
                  />
                  <p className={styles.hint}>{t('drill.editHint')}</p>
                  {state.transcriptionError !== undefined
                    ? (
                      <p className={styles.transcriptError} data-testid="gd-transcript-error" role="alert">
                        {state.transcriptionError === 'empty'
                          ? t('drill.transcriptEmpty')
                          : t('drill.transcriptFailed', { message: state.transcriptionMessage ?? '' })}
                      </p>
                    )
                    : null}
                </section>
              )
              : null}

            {state.submission !== undefined
              ? (
                <section className={styles.section} data-testid="gd-submitted">
                  <h3 className={styles.sectionTitle}>{t('drill.recorded')}</h3>
                  <p className={styles.paragraph}>{state.submission.editedTranscript}</p>
                </section>
              )
              : null}

            {attempt !== undefined
              ? (
                <section className={styles.section} data-testid="gd-review-panel" data-status={attempt.status}>
                  <h3 className={styles.sectionTitle}>{t('review.title')}</h3>
                  {attempt.markdown === ''
                    ? null
                    : <ReviewMarkdown markdown={attempt.markdown} />}
                  {attempt.status === 'failed'
                    ? (
                      <div className={styles.reviewFailure} role="alert">
                        <p className={styles.reviewFailureText}>
                          {attempt.failure === undefined
                            ? t('review.failed')
                            : t(FAILURE_KEYS[attempt.failure] ?? 'review.failed')}
                        </p>
                        {attempt.failure !== undefined && FAILURE_KEYS[attempt.failure] === undefined
                          ? <p className={styles.reviewFailureDetail}>{attempt.failure}</p>
                          : null}
                        {onRetry === undefined
                          ? null
                          : (
                            <button
                              type="button"
                              className={styles.retryButton}
                              data-testid="gd-retry"
                              onClick={() => { onRetry?.() }}
                            >
                              {t('review.retry')}
                            </button>
                          )}
                      </div>
                    )
                    : attempt.markdown === ''
                      ? <p className={styles.status} role="status">{t('review.evaluating')}</p>
                      : null}
                </section>
              )
              : null}

            {inFollowUp
              ? <FollowUpPanel followUp={followUp} t={t} showPrimary={false} />
              : null}
          </article>
        </div>
        {showBackToBottom
          ? (
            <button
              type="button"
              className={styles.backToBottom}
              data-testid="gd-back-to-bottom"
              onClick={backToBottom}
            >
              {t('scroll.backToBottom')}
            </button>
          )
          : null}
      </div>

      <footer className={styles.dock} data-testid="gd-dock">
        <button
          type="button"
          className={styles.navButton}
          data-testid="gd-previous"
          disabled={arrowsBlocked || !canPrevious}
          onClick={() => { onNavigate(-1) }}
        >
          {t('action.previous')} <kbd className={styles.kbd}>←</kbd>
        </button>
        <div className={styles.auxSlot} data-testid="gd-aux-left">
          {state.phase === 'revealing'
            ? (
              <button
                type="button"
                className={styles.auxButton}
                data-testid="gd-skip-reveal"
                onClick={() => {
                  dispatch({ type: 'SKIP_REVEAL' })
                  containerRef.current?.focus({ preventScroll: true })
                }}
              >
                {t('action.skipReveal')}
              </button>
            )
            : null}
          {state.phase === 'editing' && state.audio !== undefined
            ? (
              <button
                type="button"
                className={styles.auxButton}
                data-testid="gd-retry-transcription"
                onClick={retryTranscription}
              >
                {t('action.retryTranscription')}
              </button>
            )
            : null}
          {state.phase === 'editing'
            ? (
              <button
                type="button"
                className={styles.auxButton}
                data-testid="gd-rerecord"
                onClick={rerecord}
              >
                {t('action.rerecord')}
              </button>
            )
            : null}
        </div>
        <button
          ref={primaryRef}
          type="button"
          className={styles.primaryButton}
          data-testid="gd-primary"
          data-state={state.phase}
          disabled={primaryDisabled}
          onPointerDown={handlePrimaryPointerDown}
          onPointerUp={handlePrimaryPointerUp}
          onPointerCancel={handlePrimaryPointerUp}
          onPointerOut={handlePrimaryPointerOut}
          onClick={handlePrimaryClick}
        >
          {primary.label}
        </button>
        <div className={styles.auxSlot} data-testid="gd-aux-right" />
        <button
          type="button"
          className={styles.navButton}
          data-testid="gd-next"
          disabled={arrowsBlocked || !canNext}
          onClick={() => { onNavigate(1) }}
        >
          {t('action.next')}{' '}
          <kbd className={inFollowUp ? styles.kbdActive : styles.kbd}>
            {inFollowUp ? 'Space' : '→'}
          </kbd>
        </button>
      </footer>
    </section>
  )
}

interface SpeakingCardItemProps {
  card: SpeakingCardView
  a4Title: string | undefined
  openScript: boolean
  openSourceIds: readonly string[]
  onToggleScript: () => void
  onToggleSource: (sourceId: string) => void
  t: PropsLocale<typeof NS>['t']
}

function SpeakingCardItem({
  card,
  a4Title,
  openScript,
  openSourceIds,
  onToggleScript,
  onToggleSource,
  t,
}: SpeakingCardItemProps): ReactNode {
  const openSources = card.sources.filter(source => openSourceIds.includes(source.id))
  return (
    <li className={styles.card}>
      <div className={styles.cardHeader}>
        <code className={styles.moveType}>{card.moveType}</code>
        <span className={styles.tags}>
          {card.sources.map(source => (
            <button
              key={source.id}
              type="button"
              className={styles.tag}
              aria-expanded={openSourceIds.includes(source.id)}
              title={source.label}
              onClick={() => { onToggleSource(source.id) }}
            >
              {`[${source.tag}]`}
            </button>
          ))}
        </span>
        {card.a4Included
          ? <span className={styles.a4Badge} title={a4Title}>{t('detail.a4')}</span>
          : null}
      </div>
      <p className={styles.whenToUse}>{card.whenToUse}</p>
      <ul className={styles.outline}>
        {card.examOutline.map((bullet, index) => <li key={`${card.id}:${index}`}>{bullet}</li>)}
      </ul>
      {openSources.length > 0
        ? (
          <ul className={styles.sourceDetails}>
            {openSources.map(source => (
              <li key={source.id} className={styles.sourceDetail}>
                <span className={styles.sourceName}>{`[${source.tag}] ${source.label}`}</span>
                {source.spokenCitation === undefined
                  ? null
                  : <p className={styles.sourceLine}>{t('cards.spokenCitation')}: “{source.spokenCitation}”</p>}
                {source.a4Legend === undefined
                  ? null
                  : <p className={styles.sourceLine}>{t('cards.a4Legend')}: {source.a4Legend}</p>}
              </li>
            ))}
          </ul>
        )
        : null}
      <button
        type="button"
        className={styles.scriptToggle}
        aria-expanded={openScript}
        onClick={onToggleScript}
      >
        {openScript ? t('cards.hideScript') : t('cards.showScript')}
      </button>
      {openScript
        ? (
          <div className={styles.practiceScript}>
            <span className={styles.scriptLabel}>
              {t('detail.practiceScript')}
              {' · '}
              {t('detail.seconds', { seconds: card.practiceScript.estimatedSeconds })}
            </span>
            <p className={styles.paragraph}>{card.practiceScript.text}</p>
          </div>
        )
        : null}
    </li>
  )
}
