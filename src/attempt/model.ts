/**
 * Runtime record of one Drill Attempt. The same schema is the durable
 * `storageDomain` record, the Remote result, and the stream snapshot, so the
 * browser never sees a shape the Host did not persist.
 *
 * Timing metrics live on the record for the student's own history; every
 * Coach-facing read is built through {@link coachAttemptOf}, which removes them.
 */
import { z } from 'zod'

/** Lifecycle of one Drill Attempt from submission to terminal evaluation. */
export const AttemptStatusSchema = z.enum(['submitting', 'completed', 'failed'])

/** One rubric dimension scored by the Coach Agent. */
export const AttemptDimensionSchema = z.strictObject({
  key: z.string().min(1),
  label: z.string().min(1),
  score: z.number().optional(),
  comment: z.string(),
})

/** Structured evaluation merged from the trailing JSON block when it parses. */
export const AttemptEvaluationSchema = z.strictObject({
  overallSummary: z.string(),
  dimensions: z.array(AttemptDimensionSchema),
  actionableTips: z.array(z.string()).optional(),
  /** Renderable review body with the trailing JSON fence removed. */
  rawMarkdown: z.string(),
})

/** The immutable slice of the Scenario Card a Drill Attempt was practised against. */
export const ScenarioSnapshotSchema = z.strictObject({
  title: z.string(),
  stage: z.string(),
  latestTurnSpeaker: z.string(),
  latestTurnText: z.string(),
  latestTurnRevealedText: z.string(),
  interruptedEarly: z.boolean(),
})

/** Durable Drill Attempt record; also the wire view the browser renders. */
export const DrillAttemptSchema = z.strictObject({
  id: z.string().min(1),
  deckId: z.string().min(1),
  scenarioId: z.string().min(1),
  parentSessionId: z.string().min(1),
  scenarioSnapshot: ScenarioSnapshotSchema,
  status: AttemptStatusSchema,
  failureReason: z.string().optional(),
  createdAt: z.string().min(1),
  lastActiveAt: z.string().min(1),
  comprehensionTimeMs: z.number().int().min(0).optional(),
  waitTimeMs: z.number().int().min(0),
  speakingTimeMs: z.number().int().min(0),
  inputMode: z.enum(['voice', 'text']),
  rawTranscript: z.string().optional(),
  editedTranscript: z.string().min(1),
  sessionId: z.string().min(1),
  followUpCount: z.number().int().min(0),
  evaluation: AttemptEvaluationSchema.optional(),
  userNote: z.string().optional(),
})

/** Everything one submission needs from the drill loop; no prompt-visible timings leave the Host. */
export const SubmitDrillAttemptSchema = z.strictObject({
  deckId: z.string().min(1),
  scenarioId: z.string().min(1),
  parentSessionId: z.string().min(1),
  inputMode: z.enum(['voice', 'text']),
  comprehensionTimeMs: z.number().int().min(0).optional(),
  waitTimeMs: z.number().int().min(0),
  speakingTimeMs: z.number().int().min(0),
  rawTranscript: z.string().optional(),
  editedTranscript: z.string().min(1),
  interruptedEarly: z.boolean(),
  latestTurnRevealedText: z.string(),
})

/** Rows a plain attempt read returns unless the caller asks for fewer. */
export const ATTEMPT_LIST_LIMIT = 20

/** Bounded read of one deck's attempt history. */
export const ListAttemptsSchema = z.strictObject({
  deckId: z.string().min(1),
  limit: z.number().int().min(1).max(100).optional(),
})

/** One bounded attempt page, newest first. */
export const AttemptListSchema = z.strictObject({
  attempts: z.array(DrillAttemptSchema),
})

/** What one deck's store followers receive: the deck's complete history, or "the decks moved". */
export const StoreEventSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('attempts'), attempts: z.array(DrillAttemptSchema) }),
  z.strictObject({ type: z.literal('decks-reloaded') }),
])

/** Failure codes the Host persists on a failed Drill Attempt; both faces render them. */
export const ATTEMPT_FAILURE_REASONS = {
  hostRestarted: 'host_restarted',
  coachError: 'coach_error',
  /** Terminal frame handed to a live follower when the user deleted the record. */
  deleted: 'deleted',
} as const

/** One live stream publication for a Drill Attempt. */
export const AttemptStreamEventSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('attempt'), attempt: DrillAttemptSchema }),
  z.strictObject({ type: z.literal('markdown'), markdown: z.string() }),
])

/** Longest personal review note an attempt accepts, in characters. */
export const MAX_ATTEMPT_NOTE_CHARS = 4000

/** One follow-up exchange cold-read from the attempt's native Session log. */
export const FollowUpMessageSchema = z.strictObject({
  role: z.enum(['user', 'assistant']),
  text: z.string(),
})

/**
 * Cold playback payload: the durable record plus the Session-only follow-up
 * history, which is never duplicated into `DrillAttempt`.
 */
export const AttemptDetailSchema = z.strictObject({
  attempt: DrillAttemptSchema,
  followUps: z.array(FollowUpMessageSchema),
})

/** Timing metrics a Coach Agent must never observe, in any prompt or tool result. */
export const COACH_HIDDEN_TIMING_KEYS = ['waitTimeMs', 'speakingTimeMs', 'comprehensionTimeMs'] as const

/** Drill Attempt snapshot a Coach Agent may read: the timing metrics are absent. */
export const CoachAttemptDetailSchema = z.strictObject({
  attempt: DrillAttemptSchema.omit({ waitTimeMs: true, speakingTimeMs: true, comprehensionTimeMs: true }),
  followUps: z.array(FollowUpMessageSchema),
})

/**
 * Drop every timing metric from one attempt snapshot. Coach-facing reads build
 * their view through this instead of trusting a prompt instruction.
 *
 * @param attempt - the durable record.
 * @returns the same attempt without its timing fields.
 */
export function coachAttemptOf(attempt: DrillAttempt): CoachAttempt {
  const {
    comprehensionTimeMs: _comprehensionTimeMs,
    speakingTimeMs: _speakingTimeMs,
    waitTimeMs: _waitTimeMs,
    ...visible
  } = attempt
  return visible
}

/** One follow-up question the student asks about a finished attempt. */
export const SendFollowUpSchema = z.strictObject({
  attemptId: z.string().min(1),
  text: z.string().min(1),
})

/** One frame of a live follow-up turn. */
export const FollowUpStreamEventSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('delta'), text: z.string() }),
  z.strictObject({ type: z.literal('attempt'), attempt: DrillAttemptSchema }),
  z.strictObject({ type: z.literal('failure'), message: z.string() }),
])

export type AttemptStatus = z.infer<typeof AttemptStatusSchema>
export type AttemptDimension = z.infer<typeof AttemptDimensionSchema>
export type AttemptEvaluation = z.infer<typeof AttemptEvaluationSchema>
export type ScenarioSnapshot = z.infer<typeof ScenarioSnapshotSchema>
export type DrillAttempt = z.infer<typeof DrillAttemptSchema>
export type SubmitDrillAttempt = z.infer<typeof SubmitDrillAttemptSchema>
export type AttemptStreamEvent = z.infer<typeof AttemptStreamEventSchema>
export type FollowUpMessage = z.infer<typeof FollowUpMessageSchema>
export type AttemptDetail = z.infer<typeof AttemptDetailSchema>
export type CoachAttemptDetail = z.infer<typeof CoachAttemptDetailSchema>
export type CoachAttempt = CoachAttemptDetail['attempt']
export type SendFollowUp = z.infer<typeof SendFollowUpSchema>
export type FollowUpStreamEvent = z.infer<typeof FollowUpStreamEventSchema>
export type ListAttempts = z.infer<typeof ListAttemptsSchema>
export type AttemptList = z.infer<typeof AttemptListSchema>
export type StoreEvent = z.infer<typeof StoreEventSchema>
