/**
 * Runtime record of one Drill Attempt. The same schema is the durable
 * `storageDomain` record, the Remote result, and the stream snapshot, so the
 * browser never sees a shape the Host did not persist.
 *
 * Timing metrics live on the record for the student's own history, but the
 * Coach Agent prompt is assembled without them.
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

/** Failure codes the Host persists on a failed Drill Attempt; both faces render them. */
export const ATTEMPT_FAILURE_REASONS = {
  hostRestarted: 'host_restarted',
  coachError: 'coach_error',
} as const

/** One live stream publication for a Drill Attempt. */
export const AttemptStreamEventSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('attempt'), attempt: DrillAttemptSchema }),
  z.strictObject({ type: z.literal('markdown'), markdown: z.string() }),
])

export type AttemptStatus = z.infer<typeof AttemptStatusSchema>
export type AttemptDimension = z.infer<typeof AttemptDimensionSchema>
export type AttemptEvaluation = z.infer<typeof AttemptEvaluationSchema>
export type ScenarioSnapshot = z.infer<typeof ScenarioSnapshotSchema>
export type DrillAttempt = z.infer<typeof DrillAttemptSchema>
export type SubmitDrillAttempt = z.infer<typeof SubmitDrillAttemptSchema>
export type AttemptStreamEvent = z.infer<typeof AttemptStreamEventSchema>
