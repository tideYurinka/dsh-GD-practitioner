/**
 * Wire contract shared by the Host service and the browser view. Everything here
 * is plain JSON: it crosses the DSH Remote boundary unchanged and never carries
 * parsed YAML internals such as Sets or class instances.
 */

/** Why one deck file was skipped or one scenario card was rejected. */
export type DeckLoadWarningCode =
  | 'deck_invalid'
  | 'yaml_parse'
  | 'schema_invalid'
  | 'strict_language'
  | 'a4_invalid'

/** One non-blocking load problem, reported beside the cards that did load. */
export interface DeckLoadWarning {
  /** Deck directory slug the file belongs to. */
  deckId: string
  /** Deck-relative path of the offending file. */
  file: string
  /** Scenario id when the file parsed far enough to name one. */
  scenarioId?: string
  code: DeckLoadWarningCode
  /** Diagnostic text; the view localizes the label and shows this verbatim. */
  message: string
}

/** Source kinds declared by the deck schema. */
export type SourceKind = 'main' | 'assigned_source' | 'peer_source' | 'external'

/** Which reading a scenario's turn is anchored in. */
export type SourcePerspective = 'core' | 'peer' | 'cross' | 'open'

/** One `sourceCatalog` entry as the view needs it. */
export interface SourceEntryView {
  id: string
  /** Static bracket code without brackets, e.g. `M` or `1`. */
  tag: string
  kind: SourceKind
  label: string
  /** How the source is named aloud; the deck schema requires it for external references. */
  spokenCitation?: string
  /** Compact A4-sheet legend; the deck schema requires it for external references. */
  a4Legend?: string
}

/** A deck stage the scenario tree groups by. */
export interface StageView {
  id: string
  label: string
  description: string
  targetDurationMinutes?: string
}

/** One row of the scenario tree. */
export interface ScenarioRef {
  id: string
  order: number
  title: string
  stage: string
  likelihood: number
}

/** The deck's grading scale, used to scale the tree's score icons. */
export interface DeckRubricView {
  maxTotalScore: number
}

/** A loaded deck as the deck switcher and scenario tree consume it. */
export interface DeckSummary {
  id: string
  title: string
  cardLanguage: string
  strictExamLanguage: boolean
  stages: StageView[]
  scenarios: ScenarioRef[]
  rubric?: DeckRubricView
}

/** Everything the browsing view needs for its deck switcher and tree. */
export interface DeckCatalog {
  /** Resolved decks root the scan read, shown when it holds no deck. */
  decksRoot: string
  decks: DeckSummary[]
  warnings: DeckLoadWarning[]
}

/** Host-side practice preferences the view probes once per mount. */
export interface PracticePreferences {
  /** Provider id from the plugin row's `speechProviderId`; `null` when unset. */
  speechProviderId: string | null
  /** Default Speaking Card reveal pace of the plugin row, in words per minute. */
  defaultWpm: number
}

/** One discussion turn as authored in the YAML. */
export interface DiscussionTurn {
  speaker: string
  text: string
}

/** A recommended Speaking Card with its source references resolved. */
export interface SpeakingCardView {
  id: string
  moveType: string
  whenToUse: string
  /** Resolved `sourceCatalog` entries, in declaration order. */
  sourceRefs: SourceEntryView[]
  examOutline: string[]
  practiceScript: {
    text: string
    estimatedSeconds: number
  }
  /** Whether the deck's optional A4 manifest compiles this card. */
  includedInA4: boolean
}

/** One scenario card as the reading pane consumes it. */
export interface ScenarioDetail {
  deckId: string
  id: string
  order: number
  title: string
  stage: string
  sourcePerspective: SourcePerspective
  likelihood: number
  likelihoodReason?: string
  background: string
  priorTurns: DiscussionTurn[]
  latestTurn: DiscussionTurn
  speakingCards: SpeakingCardView[]
}

/** One scenario of a deck overview, with the history derived from its attempts. */
export interface DeckOverviewScenario {
  id: string
  order: number
  title: string
  stage: string
  likelihood: number
  /** Stored attempts for this scenario, whatever their status. */
  attempts: number
  /** Attempts that were evaluated, which is what "practiced" means. */
  completed: number
  /** Total of the most recent evaluated attempt, when the coach scored one. */
  latestScore?: number
  /** Wait time of the most recent attempt, whatever its status. */
  latestWaitMs?: number
}

/** A scenario whose card left the deck but whose attempts remain. */
export interface DeckOverviewArchived {
  scenarioId: string
  title: string
  attempts: number
}

/** The three deck-level metrics the scenario tree shows above its groups. */
export interface DeckOverviewMetrics {
  /** Scenarios with at least one evaluated attempt. */
  practiced: number
  /** Mean wait of the deck's evaluated attempts; `null` before the first one. */
  averageWaitMs: number | null
  /** Mean score of the newest evaluated attempts; `null` before the first evaluation. */
  recentAverageScore: number | null
}

/** One deck's practice state: its cards, its history, and the metrics over both. */
export interface DeckOverview {
  deckId: string
  title: string
  cardLanguage: string
  strictExamLanguage: boolean
  /** The deck's grading scale, so a score is never compared against a guess. */
  maxTotalScore: number | null
  stages: StageView[]
  scenarios: DeckOverviewScenario[]
  /** Attempts whose Scenario Card is no longer on disk, newest group first. */
  archived: DeckOverviewArchived[]
  /** Non-blocking load problems of this deck's files. */
  warnings: DeckLoadWarning[]
  metrics: DeckOverviewMetrics
}

/** One `sourceCatalog` entry as an Agent-facing excerpt read. */
export interface SourceExcerpt {
  deckId: string
  sourceId: string
  /** Static bracket code without brackets, e.g. `M` or `1`. */
  tag: string
  kind: SourceKind
  label: string
  /** Descriptive text the catalog holds, at most {@link SOURCE_EXCERPT_MAX_CHARS} characters. */
  excerpt: string
  /** Whether the description was cut at the character limit. */
  truncated: boolean
}

/** Longest personal review note an attempt accepts, in characters. */
export const MAX_ATTEMPT_NOTE_LENGTH = 4_000

/** How many recent evaluated attempts the deck's score metric averages. */
export const RECENT_SCORE_WINDOW = 5

/** Longest source-catalog description one Agent-facing read returns, in characters. */
export const SOURCE_EXCERPT_MAX_CHARS = 2_000

/** Where one Drill Attempt stands: in flight, evaluated, or awaiting a retry. */
export type DrillAttemptStatus = 'submitting' | 'completed' | 'failed'

/**
 * The scenario as it read when the attempt was submitted. Cards may be edited or
 * deleted later, so the attempt keeps its own copy and never shows someone
 * else's scenario under this history row.
 */
export interface DrillAttemptSnapshot {
  title: string
  stage: string
  latestTurnSpeaker: string
  latestTurnText: string
  /** Prefix the reader had actually read when they interrupted the reveal. */
  latestTurnRevealedText: string
  interruptedEarly: boolean
}

/** One rubric dimension the Coach Agent scored. */
export interface DrillEvaluationDimension {
  key: string
  label: string
  score?: number
  comment: string
}

/** The Coach Agent's Turn 1 verdict, structured and raw. */
export interface DrillEvaluation {
  overallSummary: string
  dimensions: DrillEvaluationDimension[]
  actionableTips?: string[]
  /** Markdown body with the trailing structured block removed. */
  rawMarkdown: string
}

/** One persisted Drill Attempt. */
export interface DrillAttempt {
  id: string
  deckId: string
  scenarioId: string
  /** Outer host Session the attempt was submitted from; provenance only. */
  parentSessionId?: string
  scenarioSnapshot: DrillAttemptSnapshot
  status: DrillAttemptStatus
  failureReason?: string
  createdAt: string
  lastActiveAt: string
  comprehensionTimeMs?: number
  waitTimeMs: number
  speakingTimeMs: number
  inputMode: 'voice' | 'text'
  /** Unedited speech-recognition text, kept when the reader corrected it. */
  rawTranscript?: string
  editedTranscript: string
  /** Dedicated Coach Agent Session, one per attempt. */
  sessionId: string
  followUpCount: number
  evaluation?: DrillEvaluation
  userNote?: string
}

/**
 * The finished turn as the view hands it over. Timing fields travel with it so
 * the attempt row can show them, but they never reach a Coach Agent prompt.
 */
export interface DrillSubmissionInput {
  scenarioId: string
  editedTranscript: string
  comprehensionTimeMs: number
  waitTimeMs: number
  speakingTimeMs: number
  interruptedEarly: boolean
  latestTurnRevealedText: string
  inputMode: 'voice' | 'text'
  rawTranscript?: string
}

/**
 * One item of a review stream: the coach's markdown as it stands, then the
 * persisted attempt once the turn has settled.
 */
export type AttemptStreamEvent =
  | { readonly kind: 'review'; readonly markdown: string; readonly status: DrillAttemptStatus }
  | { readonly kind: 'settled'; readonly attempt: DrillAttempt }

/** How many recent attempts one tree listing or stream snapshot carries. */
export const ATTEMPT_WINDOW_LIMIT = 200

/**
 * One attempt as the scenario tree renders it. The tree never needs the
 * transcript or the raw review, so those never cross the wire for a history row.
 */
export interface DrillAttemptSummary {
  id: string
  scenarioId: string
  status: DrillAttemptStatus
  createdAt: string
  lastActiveAt: string
  waitTimeMs: number
  speakingTimeMs: number
  /** Scenario title as it read when the attempt was submitted. */
  title: string
  /** Sum of the rubric dimensions the coach scored; absent until an evaluation settles. */
  totalScore?: number
}

/**
 * One item of the deck's attempt stream: the complete tree snapshot after a
 * storage-domain write, or a notice that the deck was re-read from disk.
 */
export type DrillStoreEvent =
  | {
    readonly kind: 'attempts'
    readonly deckId: string
    readonly attempts: readonly DrillAttemptSummary[]
  }
  | { readonly kind: 'reload'; readonly deckId: string }

/** One follow-up exchange as the Coach Session recorded it. */
export interface FollowUpMessage {
  role: 'user' | 'assistant'
  text: string
}

/**
 * A stored attempt together with the follow-up conversation its Coach Session
 * already holds. Reading this never wakes the Agent.
 */
export interface AttemptDetail {
  attempt: DrillAttempt
  /** Follow-up questions and answers, oldest first, without the Turn 1 review. */
  followUps: FollowUpMessage[]
}

/**
 * One item of a follow-up stream: the next piece of the coach's reply, then the
 * attempt with its incremented follow-up count once the turn has settled.
 */
export type FollowUpStreamEvent =
  | { readonly kind: 'delta'; readonly text: string }
  | { readonly kind: 'settled'; readonly attempt: DrillAttempt }
  | { readonly kind: 'failed'; readonly message: string }
