/**
 * Pure Scenario Drill state machine: the decision-rich core of the keyboard
 * practice loop, kept out of the view so every transition is testable without
 * DOM, React, or a real clock. Time is an input, never a hidden clock read, and
 * the only side effect (timers, focus, submission) lives in the view.
 *
 * The loop covers the pure keyboard turn (`comprehending` → `revealing` →
 * `waiting` → `speaking` → `evaluating`), the voice turn's extra legs
 * (`transcribing` → `editing`) where the recognized transcript is reviewed
 * before submission, and the post-review follow-up loop (`follow_up_ready` →
 * `follow_up_recording` → `follow_up_draft` → `follow_up_streaming`). Timers
 * freeze the moment a recording ends, so recognition latency never counts as
 * speaking time.
 */

/**
 * Tuning values of the drill contract: the reveal debounce, the Push-to-Talk
 * tap guard, the follow-up short/long press threshold, and the two auto-stop
 * caps of a formal turn and a follow-up recording.
 */
export const DRILL_CONSTANTS = {
  /** A jump-in this soon after the reveal starts is a mis-click. */
  DEBOUNCE_REVEAL_MS: 300,
  /** Push-to-talk taps shorter than this are accidents, not responses. */
  MIN_PTT_SPEAK_MS: 400,
  /** In `follow_up_ready`, a shorter Space press moves to the next card. */
  FOLLOWUP_LONG_PRESS_MS: 350,
  /** The formal turn stops by itself here. */
  MAX_SPEAKING_MS: 120_000,
  /** Follow-up capture stops by itself here. */
  MAX_FOLLOWUP_MS: 60_000,
} as const

/** Every phase the drill can be in; this ticket drives the first four. */
export type DrillPhase =
  | 'comprehending'
  | 'revealing'
  | 'waiting'
  | 'speaking'
  | 'transcribing'
  | 'editing'
  | 'evaluating'
  | 'failed'
  | 'follow_up_ready'
  | 'follow_up_recording'
  | 'follow_up_draft'
  | 'follow_up_streaming'

/** Reading paces a deck owner can persist for the paced reveal. */
export const DRILL_WPMS = [120, 150, 180] as const
export type DrillWpm = (typeof DRILL_WPMS)[number]
export const DEFAULT_DRILL_WPM: DrillWpm = 150

/** Narrow any persisted or user-supplied value to a selectable pace. */
export function toDrillWpm(value: unknown): DrillWpm {
  const numeric = Number(value)
  return DRILL_WPMS.find(wpm => wpm === numeric) ?? DEFAULT_DRILL_WPM
}

/** The first word lands quickly so the turn feels live rather than stalled. */
const FIRST_REVEAL_DELAY_MS = 120
/** A full stop reads as a breath; a comma only as a half beat. */
const SENTENCE_PAUSE_FACTOR = 2.4
const CLAUSE_PAUSE_FACTOR = 1.5

/** A guard hit worth telling the reader about without blocking the loop. */
export type DrillNotice = 'reveal_debounced' | 'empty_response' | 'tap_too_short'

/** Colour band of the top timer, resolved from the active phase's threshold. */
export type TimerBand = 'muted' | 'neutral' | 'green' | 'amber' | 'red'

/** What one finished turn hands to the submission port. */
export interface DrillSubmission {
  scenarioId: string
  /** What the reader actually wrote, without surrounding blank space. */
  editedTranscript: string
  comprehensionTimeMs: number
  waitTimeMs: number
  speakingTimeMs: number
  /** True when the reader jumped in before the latest turn finished streaming. */
  interruptedEarly: boolean
  /** The prefix that was on screen when the turn ended. */
  latestTurnRevealedText: string
  inputMode: 'text' | 'voice'
  /** What speech recognition produced, before the reader's edits. */
  rawTranscript?: string
}

/** Everything the drill view and its timer effects read. */
export interface DrillState {
  readonly scenarioId: string
  readonly latestTurnText: string
  readonly phase: DrillPhase
  readonly wpm: DrillWpm
  /** Clock reading of the last phase entry; the reveal debounce measures from it. */
  readonly phaseEnteredAt: number
  readonly comprehensionTimeMs: number
  readonly revealedWordCount: number
  readonly waitTimeMs: number
  readonly speakingTimeMs: number
  readonly interruptedEarly: boolean
  readonly submission: DrillSubmission | null
  readonly notice: DrillNotice | null
  /** Last recognized transcript, kept as the spoken recording's original record. */
  readonly transcript: string
  /** Why the last transcription produced no usable text; a retry clears it. */
  readonly transcriptError: string | null
  /** Follow-up question being drafted or sent. */
  readonly followUpDraft: string
  /** Latest streamed follow-up reply. */
  readonly followUpReply: string
  /** Why the last follow-up recording or reply failed. */
  readonly followUpError: string | null
}

/** Commands the view dispatches; every phase-entry carries the clock reading. */
export type DrillAction =
  | { type: 'setWpm'; wpm: DrillWpm }
  | { type: 'finishComprehending'; now: number }
  | { type: 'advanceReveal'; now: number }
  | { type: 'skipReveal'; now: number }
  | { type: 'interruptReveal'; now: number }
  | { type: 'tickWait'; waitTimeMs: number }
  | { type: 'startSpeaking'; waitTimeMs: number; now: number }
  | { type: 'tickSpeaking'; speakingTimeMs: number }
  | { type: 'finishSpeaking'; transcript: string; now: number }
  /** The voice recording ended: freeze the clock while recognition runs. */
  | { type: 'suspendSpeaking'; speakingTimeMs: number; now: number }
  /** A press too short to be a response returns to waiting without sending audio. */
  | { type: 'cancelSpeaking'; waitTimeMs: number; now: number; notice: DrillNotice | null }
  | { type: 'finishTranscribing'; transcript: string; now: number }
  | { type: 'failTranscribing'; message: string; now: number }
  /** Esc during recognition returns to editing with the recording still retryable. */
  | { type: 'cancelTranscribing'; now: number }
  /** Retry the retained recording from the editing screen. */
  | { type: 'beginTranscribing'; now: number }
  /** Throw the transcript away and type a fresh answer in the same screen. */
  | { type: 'discardTranscript' }
  /** Record again from the editing screen. */
  | { type: 'resumeWaiting'; waitTimeMs: number; now: number }
  | { type: 'submitEditing'; transcript: string; now: number }
  | { type: 'evaluationFailed'; now: number }
  | { type: 'evaluationResumed'; now: number }
  /** Turn 1 settled: the attempt becomes playable and accepts follow-ups. */
  | { type: 'reviewSettled'; now: number }
  /** The learner pressed to hold a voice follow-up. */
  | { type: 'startFollowUpRecording'; now: number }
  /** Esc, blur, or a drag out of the button cancelled the follow-up recording. */
  | { type: 'cancelFollowUpRecording'; now: number }
  /** The follow-up recording was transcribed. */
  | { type: 'followUpTranscribed'; question: string; now: number }
  /** Type a follow-up instead of speaking it. */
  | { type: 'openFollowUpDraft'; now: number }
  /** Recognition produced nothing usable; the draft opens for typing instead. */
  | { type: 'failFollowUpTranscription'; message: string; now: number }
  | { type: 'setFollowUpDraft'; text: string }
  /** Esc in the draft clears it and goes back to follow-up-ready. */
  | { type: 'clearFollowUpDraft'; now: number }
  | { type: 'submitFollowUp'; now: number }
  | { type: 'followUpDelta'; text: string }
  | { type: 'followUpSettled'; now: number }
  | { type: 'followUpFailed'; message: string; now: number }
  /** Start the same scenario over; the next submission appends a new attempt. */
  | { type: 'redrill'; now: number }

/** Words of one turn, as the paced reveal counts them. */
function splitWords(text: string): string[] {
  return text.trim().split(/\s+/u)
}

/** The latest turn as much as it has been revealed so far. */
export function revealedText(state: DrillState): string {
  return splitWords(state.latestTurnText).slice(0, state.revealedWordCount).join(' ')
}

/** Whether the latest turn may be shown at all; comprehension hides spoilers. */
export function isLatestTurnVisible(state: DrillState): boolean {
  return state.phase !== 'comprehending'
}

/**
 * How long the next revealed word waits before it appears.
 * @param state - a drill in `revealing`.
 * @returns milliseconds until `advanceReveal` should be dispatched.
 */
export function revealDelayMs(state: DrillState): number {
  if (state.revealedWordCount === 0) return FIRST_REVEAL_DELAY_MS
  const words = splitWords(state.latestTurnText)
  const previous = words[state.revealedWordCount - 1] ?? ''
  const beat = 60_000 / state.wpm
  if (/[.?!]$/u.test(previous)) return Math.round(beat * SENTENCE_PAUSE_FACTOR)
  if (/[,;:—]$/u.test(previous)) return Math.round(beat * CLAUSE_PAUSE_FACTOR)
  return Math.round(beat)
}

/**
 * Whether a hold began inside the reveal debounce and must not start a recording.
 * @param state - a drill in `revealing`.
 * @param now - clock reading of the press.
 */
export function pttDebounceBlocked(state: DrillState, now: number): boolean {
  return state.phase === 'revealing' && now - state.phaseEnteredAt < DRILL_CONSTANTS.DEBOUNCE_REVEAL_MS
}

/** Arrow navigation is guarded only while an attempt is in flight. */
export function isArrowBlocked(phase: DrillPhase): boolean {
  return phase === 'speaking' || phase === 'transcribing' || phase === 'editing'
}

/** Whether the drill is in the post-review follow-up loop. */
export function isFollowUpPhase(phase: DrillPhase): boolean {
  return phase === 'follow_up_ready'
    || phase === 'follow_up_recording'
    || phase === 'follow_up_draft'
    || phase === 'follow_up_streaming'
}

/** Wait-latency band: the faster the reaction, the greener the timer. */
export function waitBand(ms: number): TimerBand {
  if (ms <= 2_000) return 'green'
  if (ms <= 4_000) return 'amber'
  return 'red'
}

/** Speaking length band; the turn auto-stops once it reaches two minutes. */
export function speakingBand(ms: number): TimerBand {
  if (ms < 30_000) return 'neutral'
  if (ms <= 60_000) return 'green'
  if (ms <= 90_000) return 'amber'
  return 'red'
}

/** One decimal place, so the timer is steady at a 100 ms tick. */
export function formatSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`
}

/** Create the drill for one scenario card, entered at `now`. */
export function createDrillState(input: {
  scenarioId: string
  latestTurnText: string
  wpm: DrillWpm
  now: number
}): DrillState {
  return {
    scenarioId: input.scenarioId,
    latestTurnText: input.latestTurnText,
    phase: 'comprehending',
    wpm: input.wpm,
    phaseEnteredAt: input.now,
    comprehensionTimeMs: 0,
    revealedWordCount: 0,
    waitTimeMs: 0,
    speakingTimeMs: 0,
    interruptedEarly: false,
    submission: null,
    notice: null,
    transcript: '',
    transcriptError: null,
    followUpDraft: '',
    followUpReply: '',
    followUpError: null,
  }
}

/** Apply one command; commands that do not fit the phase leave the drill alone. */
export function reduceDrill(state: DrillState, action: DrillAction): DrillState {
  switch (action.type) {
    case 'setWpm':
      return { ...state, wpm: action.wpm }

    case 'redrill':
      // The same card starts over; the Host appends a brand-new attempt on submit.
      return {
        ...state,
        phase: 'comprehending',
        phaseEnteredAt: action.now,
        comprehensionTimeMs: 0,
        revealedWordCount: 0,
        waitTimeMs: 0,
        speakingTimeMs: 0,
        interruptedEarly: false,
        submission: null,
        notice: null,
        transcript: '',
        transcriptError: null,
        followUpDraft: '',
        followUpReply: '',
        followUpError: null,
      }

    case 'finishComprehending': {
      if (state.phase !== 'comprehending') return state
      return {
        ...state,
        phase: 'revealing',
        phaseEnteredAt: action.now,
        comprehensionTimeMs: action.now - state.phaseEnteredAt,
        revealedWordCount: 0,
        notice: null,
      }
    }

    case 'advanceReveal': {
      if (state.phase !== 'revealing') return state
      const total = splitWords(state.latestTurnText).length
      const next = Math.min(total, state.revealedWordCount + 1)
      if (next >= total) {
        return { ...state, phase: 'waiting', phaseEnteredAt: action.now, revealedWordCount: total, waitTimeMs: 0 }
      }
      return { ...state, revealedWordCount: next }
    }

    case 'skipReveal': {
      if (state.phase !== 'revealing') return state
      return {
        ...state,
        phase: 'waiting',
        phaseEnteredAt: action.now,
        revealedWordCount: splitWords(state.latestTurnText).length,
        waitTimeMs: 0,
        notice: null,
      }
    }

    case 'interruptReveal': {
      if (state.phase !== 'revealing') return state
      if (pttDebounceBlocked(state, action.now)) {
        return { ...state, notice: 'reveal_debounced' }
      }
      return {
        ...state,
        phase: 'speaking',
        phaseEnteredAt: action.now,
        interruptedEarly: true,
        waitTimeMs: 0,
        speakingTimeMs: 0,
        notice: null,
      }
    }

    case 'tickWait':
      if (state.phase !== 'waiting') return state
      return { ...state, waitTimeMs: action.waitTimeMs }

    case 'startSpeaking': {
      if (state.phase !== 'waiting') return state
      return {
        ...state,
        phase: 'speaking',
        phaseEnteredAt: action.now,
        waitTimeMs: action.waitTimeMs,
        speakingTimeMs: 0,
        notice: null,
      }
    }

    case 'tickSpeaking': {
      if (state.phase !== 'speaking') return state
      const capped = Math.min(action.speakingTimeMs, DRILL_CONSTANTS.MAX_SPEAKING_MS)
      return capped === state.speakingTimeMs ? state : { ...state, speakingTimeMs: capped }
    }

    case 'evaluationFailed': {
      if (state.phase !== 'evaluating') return state
      return { ...state, phase: 'failed', phaseEnteredAt: action.now }
    }

    case 'evaluationResumed': {
      if (state.phase !== 'failed') return state
      return { ...state, phase: 'evaluating', phaseEnteredAt: action.now }
    }

    case 'reviewSettled': {
      if (state.phase !== 'evaluating') return state
      return {
        ...state,
        phase: 'follow_up_ready',
        phaseEnteredAt: action.now,
        followUpDraft: '',
        followUpReply: '',
        followUpError: null,
      }
    }

    case 'startFollowUpRecording': {
      if (state.phase !== 'follow_up_ready') return state
      return { ...state, phase: 'follow_up_recording', phaseEnteredAt: action.now, followUpError: null }
    }

    case 'cancelFollowUpRecording': {
      if (state.phase !== 'follow_up_recording') return state
      return { ...state, phase: 'follow_up_ready', phaseEnteredAt: action.now, followUpError: null }
    }

    case 'openFollowUpDraft': {
      if (state.phase !== 'follow_up_ready') return state
      return {
        ...state,
        phase: 'follow_up_draft',
        phaseEnteredAt: action.now,
        followUpDraft: '',
        followUpReply: '',
        followUpError: null,
      }
    }

    case 'followUpTranscribed': {
      if (state.phase !== 'follow_up_recording') return state
      return {
        ...state,
        phase: 'follow_up_draft',
        phaseEnteredAt: action.now,
        followUpDraft: action.question.trim(),
        followUpReply: '',
        followUpError: null,
      }
    }

    case 'failFollowUpTranscription': {
      if (state.phase !== 'follow_up_recording') return state
      // The draft still opens: a failed take must not strand the follow-up.
      return {
        ...state,
        phase: 'follow_up_draft',
        phaseEnteredAt: action.now,
        followUpDraft: '',
        followUpReply: '',
        followUpError: action.message,
      }
    }

    case 'setFollowUpDraft': {
      if (state.phase !== 'follow_up_draft') return state
      return { ...state, followUpDraft: action.text }
    }

    case 'clearFollowUpDraft': {
      if (state.phase !== 'follow_up_draft') return state
      return {
        ...state,
        phase: 'follow_up_ready',
        phaseEnteredAt: action.now,
        followUpDraft: '',
        followUpError: null,
      }
    }

    case 'submitFollowUp': {
      if (state.phase !== 'follow_up_draft') return state
      if (state.followUpDraft.trim() === '') return { ...state, notice: 'empty_response' }
      return {
        ...state,
        phase: 'follow_up_streaming',
        phaseEnteredAt: action.now,
        followUpDraft: '',
        followUpReply: '',
        followUpError: null,
        notice: null,
      }
    }

    case 'followUpDelta': {
      if (state.phase !== 'follow_up_streaming') return state
      return { ...state, followUpReply: state.followUpReply + action.text }
    }

    case 'followUpSettled': {
      if (state.phase !== 'follow_up_streaming') return state
      return { ...state, phase: 'follow_up_ready', phaseEnteredAt: action.now, followUpError: null }
    }

    case 'followUpFailed': {
      if (state.phase !== 'follow_up_streaming') return state
      return {
        ...state,
        phase: 'follow_up_ready',
        phaseEnteredAt: action.now,
        followUpError: action.message,
      }
    }

    case 'finishSpeaking': {
      if (state.phase !== 'speaking' || state.submission !== null) return state
      const editedTranscript = action.transcript.trim()
      if (editedTranscript === '') return { ...state, notice: 'empty_response' }
      return submitted(state, editedTranscript, 'text', action.now)
    }

    case 'suspendSpeaking': {
      if (state.phase !== 'speaking' || state.submission !== null) return state
      return {
        ...state,
        phase: 'transcribing',
        phaseEnteredAt: action.now,
        speakingTimeMs: Math.min(action.speakingTimeMs, DRILL_CONSTANTS.MAX_SPEAKING_MS),
        notice: null,
      }
    }

    case 'cancelSpeaking': {
      if (state.phase !== 'speaking' || state.submission !== null) return state
      // A false start is still latency: the reader had not begun responding yet,
      // so the wait clock keeps counting through it instead of losing the press.
      const total = action.waitTimeMs + Math.max(0, action.now - state.phaseEnteredAt)
      return {
        ...state,
        phase: 'waiting',
        phaseEnteredAt: action.now - total,
        waitTimeMs: total,
        notice: action.notice,
      }
    }

    case 'finishTranscribing': {
      if (state.phase !== 'transcribing') return state
      return {
        ...state,
        phase: 'editing',
        phaseEnteredAt: action.now,
        transcript: action.transcript,
        transcriptError: null,
        notice: null,
      }
    }

    case 'failTranscribing': {
      if (state.phase !== 'transcribing') return state
      return {
        ...state,
        phase: 'editing',
        phaseEnteredAt: action.now,
        transcript: '',
        transcriptError: action.message,
        notice: null,
      }
    }

    case 'cancelTranscribing': {
      if (state.phase !== 'transcribing') return state
      return { ...state, phase: 'editing', phaseEnteredAt: action.now, transcriptError: null, notice: null }
    }

    case 'beginTranscribing': {
      if (state.phase !== 'editing') return state
      return { ...state, phase: 'transcribing', phaseEnteredAt: action.now, transcriptError: null, notice: null }
    }

    case 'discardTranscript':
      if (state.phase !== 'editing') return state
      return { ...state, transcript: '', transcriptError: null, notice: null }

    case 'resumeWaiting': {
      if (state.phase !== 'editing') return state
      return {
        ...state,
        phase: 'waiting',
        phaseEnteredAt: action.now - action.waitTimeMs,
        waitTimeMs: action.waitTimeMs,
        transcript: '',
        transcriptError: null,
        notice: null,
      }
    }

    case 'submitEditing': {
      if (state.phase !== 'editing' || state.submission !== null) return state
      const editedTranscript = action.transcript.trim()
      if (editedTranscript === '') return { ...state, notice: 'empty_response' }
      return submitted(state, editedTranscript, 'voice', action.now)
    }
  }
}

/** Freeze one finished recording into the record the submission port receives. */
function submitted(
  state: DrillState,
  editedTranscript: string,
  inputMode: 'text' | 'voice',
  now: number,
): DrillState {
  return {
    ...state,
    phase: 'evaluating',
    phaseEnteredAt: now,
    submission: {
      scenarioId: state.scenarioId,
      editedTranscript,
      comprehensionTimeMs: state.comprehensionTimeMs,
      waitTimeMs: state.waitTimeMs,
      speakingTimeMs: state.speakingTimeMs,
      interruptedEarly: state.interruptedEarly,
      latestTurnRevealedText: revealedText(state),
      inputMode,
      ...inputMode === 'voice' ? { rawTranscript: state.transcript } : {},
    },
    notice: null,
  }
}
