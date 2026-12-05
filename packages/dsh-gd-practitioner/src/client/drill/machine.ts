/**
 * Pure Scenario Drill state machine: the decision-rich core of the keyboard
 * practice loop, kept out of the view so every transition is testable without
 * DOM, React, or a real clock. Time is an input, never a hidden clock read, and
 * the only side effect (timers, focus, submission) lives in the view.
 *
 * This module declares the full twelve-phase `DrillPhase` contract; the loop
 * implemented here is the keyboard-mode subset `comprehending` → `revealing` →
 * `waiting` → `speaking`. The remaining phases are reachable only once voice,
 * transcript editing, and the Coach Agent stream land.
 */

/**
 * Tuning values of the drill contract. The keyboard loop reads the reveal
 * debounce and the speaking limit; the voice Push-to-Talk and follow-up phases
 * own the remaining three.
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
export type DrillNotice = 'reveal_debounced' | 'empty_response'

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
  inputMode: 'text'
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

/** Arrow navigation is guarded only while an attempt is in flight. */
export function isArrowBlocked(phase: DrillPhase): boolean {
  return phase === 'speaking' || phase === 'transcribing' || phase === 'editing'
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
  }
}

/** Apply one command; commands that do not fit the phase leave the drill alone. */
export function reduceDrill(state: DrillState, action: DrillAction): DrillState {
  switch (action.type) {
    case 'setWpm':
      return { ...state, wpm: action.wpm }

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
      if (action.now - state.phaseEnteredAt < DRILL_CONSTANTS.DEBOUNCE_REVEAL_MS) {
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

    case 'finishSpeaking': {
      if (state.phase !== 'speaking' || state.submission !== null) return state
      const editedTranscript = action.transcript.trim()
      if (editedTranscript === '') return { ...state, notice: 'empty_response' }
      return {
        ...state,
        phase: 'evaluating',
        phaseEnteredAt: action.now,
        submission: {
          scenarioId: state.scenarioId,
          editedTranscript,
          comprehensionTimeMs: state.comprehensionTimeMs,
          waitTimeMs: state.waitTimeMs,
          speakingTimeMs: state.speakingTimeMs,
          interruptedEarly: state.interruptedEarly,
          latestTurnRevealedText: revealedText(state),
          inputMode: 'text',
        },
        notice: null,
      }
    }
  }
}
