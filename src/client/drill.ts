/**
 * Drill loop state machine for one Scenario Card. Timing inputs arrive as
 * explicit elapsed values so transitions stay deterministic under fake timers,
 * and the submission snapshot is built inside the reducer so consumers only
 * read values the user actually observed.
 */

export const DRILL_CONSTANTS = {
  /** Ignore jump-ins this soon after the reveal starts so a double tap cannot skip the cue. */
  DEBOUNCE_REVEAL_MS: 300,
  /** Push-to-Talk taps shorter than this never become a transcription request. */
  MIN_PTT_SPEAK_MS: 400,
  /** Hard stop for a spoken response. */
  MAX_SPEAKING_MS: 120_000,
  /** In `follow_up_ready`: below this a Space press walks on, above it records. */
  FOLLOWUP_LONG_PRESS_MS: 350,
  /** Hard stop for a spoken follow-up question. */
  MAX_FOLLOWUP_MS: 60_000,
} as const

export type DrillPhase =
  | 'comprehending'
  | 'revealing'
  | 'waiting'
  | 'speaking'
  | 'transcribing'
  | 'editing'
  | 'evaluating'
  | 'failed'
  /** Turn 1 is scored and locked; follow-ups and re-drilling live below this phase. */
  | 'follow_up_ready'

/** Everything a failed or completed Drill Attempt needs from the drill loop. */
export interface DrillSubmission {
  deckId: string
  scenarioId: string
  inputMode: 'voice' | 'text'
  comprehensionTimeMs: number
  waitTimeMs: number
  speakingTimeMs: number
  interruptedEarly: boolean
  latestTurnRevealedText: string
  rawTranscript?: string
  editedTranscript: string
}

export interface DrillState {
  deckId: string
  scenarioId: string
  words: readonly string[]
  phase: DrillPhase
  revealedWordCount: number
  revealEnteredAt: number
  interruptedEarly: boolean
  comprehensionTimeMs: number
  waitTimeMs: number
  speakingTimeMs: number
  /** Monotonic start of the speaking measurement; zero outside a measured turn. */
  speakingStartedAt: number
  inputMode: 'voice' | 'text'
  draft: string
  rawTranscript: string
  /** In-memory recording kept for retry or manual fallback after a failed/empty transcription. */
  audio: Uint8Array | undefined
  transcriptionError: 'empty' | 'failed' | undefined
  transcriptionMessage: string | undefined
  submission: DrillSubmission | undefined
  drawerOpen: boolean
  openScriptCardIds: readonly string[]
  openSourceIds: readonly string[]
}

export interface DrillSeed {
  deckId: string
  scenarioId: string
  latestTurnText: string
}

export type DrillAction =
  | { type: 'FINISH_COMPREHENDING'; now: number; comprehensionTimeMs: number }
  | { type: 'ADVANCE_REVEAL' }
  | { type: 'SKIP_REVEAL' }
  | { type: 'INTERRUPT_REVEAL'; now: number; startedAt: number; inputMode: 'voice' | 'text' }
  | { type: 'START_SPEAKING'; waitTimeMs: number; startedAt: number; inputMode: 'voice' | 'text' }
  | { type: 'TICK_WAIT'; waitTimeMs: number }
  | { type: 'TICK_SPEAKING'; speakingTimeMs: number }
  | { type: 'END_SPEAKING'; speakingTimeMs: number; audio: Uint8Array }
  | { type: 'TRANSCRIPTION_DONE'; text: string }
  | { type: 'TRANSCRIPTION_FAILED'; message: string }
  | { type: 'RETRY_TRANSCRIPTION' }
  | { type: 'CANCEL_TRANSCRIBING' }
  | { type: 'CANCEL_VOICE' }
  | { type: 'RESUME_REVEAL'; now: number }
  | { type: 'ABORT_VOICE'; returnTo: 'waiting' | 'editing' }
  | { type: 'RERECORD' }
  | { type: 'UPDATE_DRAFT'; text: string }
  | { type: 'SUBMIT'; speakingTimeMs: number }
  | { type: 'ATTEMPT_FAILED' }
  | { type: 'ATTEMPT_RETRY_STARTED' }
  | { type: 'ATTEMPT_COMPLETED' }
  | { type: 'TOGGLE_DRAWER' }
  | { type: 'TOGGLE_SCRIPT'; cardId: string }
  | { type: 'TOGGLE_SOURCE'; sourceId: string }

export function splitWords(text: string): string[] {
  const trimmed = text.trim()
  return trimmed === '' ? [] : trimmed.split(/\s+/)
}

export function createDrillState(seed: DrillSeed): DrillState {
  return {
    deckId: seed.deckId,
    scenarioId: seed.scenarioId,
    words: splitWords(seed.latestTurnText),
    phase: 'comprehending',
    revealedWordCount: 0,
    revealEnteredAt: 0,
    interruptedEarly: false,
    comprehensionTimeMs: 0,
    waitTimeMs: 0,
    speakingTimeMs: 0,
    speakingStartedAt: 0,
    inputMode: 'text',
    draft: '',
    rawTranscript: '',
    audio: undefined,
    transcriptionError: undefined,
    transcriptionMessage: undefined,
    submission: undefined,
    drawerOpen: false,
    openScriptCardIds: [],
    openSourceIds: [],
  }
}

export function revealedText(state: DrillState): string {
  return state.words.slice(0, state.revealedWordCount).join(' ')
}

function submitted(state: DrillState, speakingTimeMs: number): DrillState {
  const submission: DrillSubmission = {
    deckId: state.deckId,
    scenarioId: state.scenarioId,
    inputMode: state.inputMode,
    comprehensionTimeMs: state.comprehensionTimeMs,
    waitTimeMs: state.waitTimeMs,
    speakingTimeMs,
    interruptedEarly: state.interruptedEarly,
    latestTurnRevealedText: revealedText(state),
    ...state.inputMode === 'voice' ? { rawTranscript: state.rawTranscript } : {},
    editedTranscript: state.draft.trim(),
  }
  return { ...state, phase: 'evaluating', speakingTimeMs, submission }
}

function backToWaiting(state: DrillState): DrillState {
  return {
    ...state,
    phase: 'waiting',
    speakingTimeMs: 0,
    speakingStartedAt: 0,
    inputMode: 'text',
    draft: '',
    rawTranscript: '',
    audio: undefined,
    transcriptionError: undefined,
    transcriptionMessage: undefined,
    waitTimeMs: 0,
  }
}

export function drillReducer(state: DrillState, action: DrillAction): DrillState {
  switch (action.type) {
    case 'FINISH_COMPREHENDING': {
      if (state.phase !== 'comprehending') return state
      const next: DrillState = {
        ...state,
        comprehensionTimeMs: action.comprehensionTimeMs,
        revealedWordCount: state.words.length === 0 ? 0 : 1,
        revealEnteredAt: action.now,
      }
      return state.words.length === 0
        ? { ...next, phase: 'waiting', waitTimeMs: 0 }
        : { ...next, phase: 'revealing' }
    }
    case 'ADVANCE_REVEAL': {
      if (state.phase !== 'revealing') return state
      const nextCount = Math.min(state.words.length, state.revealedWordCount + 1)
      if (nextCount >= state.words.length) {
        return { ...state, revealedWordCount: nextCount, phase: 'waiting', waitTimeMs: 0 }
      }
      return { ...state, revealedWordCount: nextCount }
    }
    case 'SKIP_REVEAL': {
      if (state.phase !== 'revealing') return state
      return { ...state, revealedWordCount: state.words.length, phase: 'waiting', waitTimeMs: 0 }
    }
    case 'INTERRUPT_REVEAL': {
      if (state.phase !== 'revealing') return state
      if (action.now - state.revealEnteredAt < DRILL_CONSTANTS.DEBOUNCE_REVEAL_MS) return state
      return {
        ...state,
        phase: 'speaking',
        inputMode: action.inputMode,
        speakingStartedAt: action.startedAt,
        interruptedEarly: state.revealedWordCount < state.words.length,
        waitTimeMs: 0,
        speakingTimeMs: 0,
      }
    }
    case 'START_SPEAKING': {
      if (state.phase !== 'waiting') return state
      return {
        ...state,
        phase: 'speaking',
        inputMode: action.inputMode,
        speakingStartedAt: action.startedAt,
        waitTimeMs: action.waitTimeMs,
        speakingTimeMs: 0,
      }
    }
    case 'TICK_WAIT':
      if (state.phase !== 'waiting') return state
      return { ...state, waitTimeMs: action.waitTimeMs }
    case 'TICK_SPEAKING': {
      if (state.phase !== 'speaking') return state
      const elapsed = Math.min(action.speakingTimeMs, DRILL_CONSTANTS.MAX_SPEAKING_MS)
      if (elapsed < DRILL_CONSTANTS.MAX_SPEAKING_MS) return { ...state, speakingTimeMs: elapsed }
      if (state.draft.trim() === '') return { ...state, speakingTimeMs: DRILL_CONSTANTS.MAX_SPEAKING_MS }
      if (state.inputMode === 'voice') return { ...state, speakingTimeMs: DRILL_CONSTANTS.MAX_SPEAKING_MS }
      return submitted(state, DRILL_CONSTANTS.MAX_SPEAKING_MS)
    }
    case 'END_SPEAKING': {
      if (state.phase !== 'speaking' || state.inputMode !== 'voice') return state
      return {
        ...state,
        phase: 'transcribing',
        speakingTimeMs: Math.min(action.speakingTimeMs, DRILL_CONSTANTS.MAX_SPEAKING_MS),
        audio: action.audio,
        rawTranscript: '',
        transcriptionError: undefined,
        transcriptionMessage: undefined,
      }
    }
    case 'TRANSCRIPTION_DONE': {
      if (state.phase !== 'transcribing') return state
      const text = action.text.trim()
      return {
        ...state,
        phase: 'editing',
        draft: text,
        rawTranscript: text,
        transcriptionError: text === '' ? 'empty' : undefined,
        transcriptionMessage: undefined,
      }
    }
    case 'TRANSCRIPTION_FAILED': {
      if (state.phase !== 'transcribing') return state
      return {
        ...state,
        phase: 'editing',
        draft: '',
        transcriptionError: 'failed',
        transcriptionMessage: action.message,
      }
    }
    case 'RETRY_TRANSCRIPTION': {
      if (state.phase !== 'editing' || state.audio === undefined) return state
      return {
        ...state,
        phase: 'transcribing',
        transcriptionError: undefined,
        transcriptionMessage: undefined,
      }
    }
    case 'CANCEL_TRANSCRIBING': {
      if (state.phase !== 'transcribing') return state
      return {
        ...state,
        phase: 'editing',
        draft: state.rawTranscript,
        transcriptionError: undefined,
        transcriptionMessage: undefined,
      }
    }
    case 'CANCEL_VOICE': {
      if (state.phase !== 'speaking' || state.inputMode !== 'voice') return state
      return backToWaiting(state)
    }
    case 'RESUME_REVEAL': {
      if (state.phase !== 'speaking' || state.inputMode !== 'voice') return state
      return {
        ...state,
        phase: 'revealing',
        inputMode: 'text',
        interruptedEarly: false,
        speakingTimeMs: 0,
        speakingStartedAt: 0,
        waitTimeMs: 0,
        revealEnteredAt: action.now,
      }
    }
    case 'ABORT_VOICE': {
      if (action.returnTo === 'editing') {
        if (state.phase !== 'transcribing') return state
        return { ...state, phase: 'editing', draft: state.rawTranscript }
      }
      if (state.phase !== 'speaking') return state
      return backToWaiting(state)
    }
    case 'RERECORD': {
      if (state.phase !== 'editing') return state
      return backToWaiting(state)
    }
    case 'UPDATE_DRAFT':
      return { ...state, draft: action.text }
    case 'SUBMIT': {
      if (state.phase !== 'speaking' && state.phase !== 'editing') return state
      if (state.draft.trim() === '') return state
      return submitted(state, Math.min(action.speakingTimeMs, DRILL_CONSTANTS.MAX_SPEAKING_MS))
    }
    case 'ATTEMPT_FAILED':
      if (state.phase !== 'evaluating') return state
      return { ...state, phase: 'failed' }
    case 'ATTEMPT_RETRY_STARTED':
      if (state.phase !== 'failed') return state
      return { ...state, phase: 'evaluating' }
    case 'ATTEMPT_COMPLETED':
      if (state.phase !== 'evaluating') return state
      return { ...state, phase: 'follow_up_ready' }
    case 'TOGGLE_DRAWER':
      return { ...state, drawerOpen: !state.drawerOpen }
    case 'TOGGLE_SCRIPT':
      return { ...state, openScriptCardIds: toggle(state.openScriptCardIds, action.cardId) }
    case 'TOGGLE_SOURCE':
      return { ...state, openSourceIds: toggle(state.openSourceIds, action.sourceId) }
  }
}

function toggle(ids: readonly string[], id: string): readonly string[] {
  return ids.includes(id) ? ids.filter(candidate => candidate !== id) : [...ids, id]
}

export type TimerTone = 'neutral' | 'green' | 'amber' | 'red'

export function waitTone(ms: number): TimerTone {
  if (ms <= 2000) return 'green'
  if (ms <= 4000) return 'amber'
  return 'red'
}

export function speakingTone(ms: number): TimerTone {
  if (ms < 30_000) return 'neutral'
  if (ms <= 60_000) return 'green'
  if (ms <= 90_000) return 'amber'
  return 'red'
}

export function formatWait(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`
}

export function formatSpeaking(ms: number): string {
  const tenths = Math.floor(ms / 100)
  const minutes = Math.floor(tenths / 600)
  const seconds = Math.floor((tenths % 600) / 10)
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${tenths % 10}`
}

/** Pause after one revealed word: a full stop breathes longer than a comma. */
export function revealDelayMs(previousWord: string | undefined, wpm: number): number {
  const word = previousWord ?? ''
  const multiplier = /[.?!]$/.test(word) ? 2.4 : /[,;:—]$/.test(word) ? 1.5 : 1
  return Math.round((60_000 / wpm) * multiplier)
}

/** Arrow navigation stays put while a spoken turn is in flight or being edited. */
export function isArrowBlocked(phase: DrillPhase): boolean {
  return phase === 'speaking' || phase === 'transcribing' || phase === 'editing'
}

/** Map the live RMS level onto the coarse band the top-bar waveform draws. */
export function waveLevelOf(amplitude: number): number {
  return Math.min(8, Math.max(0, Math.round(Math.sqrt(Math.max(0, amplitude)) * 12)))
}
