/**
 * Durable Drill Attempt storage over DSH's `ctx.storageDomain` (ADR-0001).
 *
 * The domain declaration below is the plain object `defineDomain` returns: a
 * name, a version, and one zod schema per table. It is spelled out here because
 * the Host bundle externalizes only Cordis and the Typert protocol, so the
 * declaration travels as data instead of as an import.
 *
 * `open` also performs the startup recovery ADR-0001 asks for: a Host restart
 * strands every attempt that was still `submitting`, and those become `failed`
 * with the learner's transcript and timers untouched so one click can retry.
 */
import { z } from 'zod'

import type { DrillAttempt, DrillEvaluation } from '../shared/contract.js'

/**
 * Domain name; it doubles as the storage backend unit name, which the backends
 * only accept as `^[a-z][a-z0-9_]*$`, so it uses an underscore.
 */
export const ATTEMPTS_DOMAIN = 'gd_practitioner'
/** Table holding one record per Drill Attempt, keyed by attempt id. */
export const ATTEMPTS_TABLE = 'attempts'
/** Why a submitting attempt was retired without an evaluation. */
export const HOST_RESTARTED = 'host_restarted'

const attemptSnapshotSchema = z.strictObject({
  title: z.string().min(1),
  stage: z.string(),
  latestTurnSpeaker: z.string().min(1),
  latestTurnText: z.string().min(1),
  latestTurnRevealedText: z.string(),
  interruptedEarly: z.boolean(),
})

const evaluationSchema = z.strictObject({
  overallSummary: z.string(),
  dimensions: z.array(z.strictObject({
    key: z.string().min(1),
    label: z.string().min(1),
    score: z.number().optional(),
    comment: z.string(),
  })),
  actionableTips: z.array(z.string()).optional(),
  rawMarkdown: z.string(),
})

export const drillAttemptSchema = z.strictObject({
  id: z.string().min(1),
  deckId: z.string().min(1),
  scenarioId: z.string().min(1),
  parentSessionId: z.string().optional(),
  scenarioSnapshot: attemptSnapshotSchema,
  status: z.enum(['submitting', 'completed', 'failed']),
  failureReason: z.string().optional(),
  createdAt: z.string().min(1),
  lastActiveAt: z.string().min(1),
  comprehensionTimeMs: z.number().optional(),
  waitTimeMs: z.number(),
  speakingTimeMs: z.number(),
  inputMode: z.enum(['voice', 'text']),
  rawTranscript: z.string().optional(),
  editedTranscript: z.string(),
  sessionId: z.string().min(1),
  followUpCount: z.number(),
  evaluation: evaluationSchema.optional(),
  userNote: z.string().optional(),
})

// The persisted schema and the wire type are declared apart; this keeps them
// from drifting without pulling zod into the browser bundle.
type SameShape<Left, Right> = [Left] extends [Right] ? [Right] extends [Left] ? true : never : never
const _attemptShapeCheck: SameShape<z.infer<typeof drillAttemptSchema>, DrillAttempt> = true
const _evaluationShapeCheck: SameShape<
  z.infer<typeof evaluationSchema>,
  DrillEvaluation
> = true
void _attemptShapeCheck
void _evaluationShapeCheck

/** The storageDomain declaration of the attempts domain. */
export const attemptsDomain = {
  name: ATTEMPTS_DOMAIN,
  version: 1,
  tables: { [ATTEMPTS_TABLE]: { valueSchema: drillAttemptSchema } },
} as const

/** The attempts table surface the store reads and writes. */
export interface AttemptTable {
  get(key: string): DrillAttempt | undefined
  entries(): IterableIterator<[string, DrillAttempt]>
  put(key: string, value: DrillAttempt): Promise<void>
  delete(key: string): Promise<boolean>
}

/** The opened domain's surface the store uses. */
export interface AttemptDomain {
  table(name: typeof ATTEMPTS_TABLE): AttemptTable
  close(): Promise<void>
}

/** The `ctx.storageDomain` facet opening a domain takes. */
export interface DomainFacilityLike {
  open(spec: typeof attemptsDomain): Promise<AttemptDomain>
}

/**
 * Read/write access to the attempts table, opened once per Host.
 *
 * Records are plain frozen-by-convention data: always replace them through
 * `put` rather than mutating a value read out of the table.
 */
export class AttemptStore {
  private readonly table: AttemptTable
  private readonly listeners = new Set<() => void>()

  private constructor(private readonly domain: AttemptDomain) {
    this.table = domain.table(ATTEMPTS_TABLE)
  }

  /**
   * Open the attempts domain.
   * @param facility - `ctx.storageDomain`.
   * @returns the store bound to the opened table.
   */
  static async open(facility: DomainFacilityLike): Promise<AttemptStore> {
    return new AttemptStore(await facility.open(attemptsDomain))
  }

  /**
   * Release the domain so a later plugin load can open it again.
   * @returns resolution after the backend unit is released.
   */
  async close(): Promise<void> {
    await this.domain.close()
  }

  /**
   * One attempt, or `undefined` when it was never stored or was deleted.
   * @param attemptId - attempt identity.
   */
  get(attemptId: string): DrillAttempt | undefined {
    return this.table.get(attemptId)
  }

  /** Every stored attempt, in table order. */
  list(): DrillAttempt[] {
    return [...this.table.entries()].map(([, attempt]) => attempt)
  }

  /**
   * Insert or replace one attempt durably.
   * @param attempt - the complete record.
   */
  async put(attempt: DrillAttempt): Promise<void> {
    await this.table.put(attempt.id, attempt)
    this.notify()
  }

  /**
   * Remove one attempt record durably.
   * @param attemptId - attempt identity.
   * @returns whether the record existed.
   */
  async delete(attemptId: string): Promise<boolean> {
    const deleted = await this.table.delete(attemptId)
    if (deleted) this.notify()
    return deleted
  }

  /**
   * Observe every write that went through this store.
   *
   * Attempts are only written through this store, so notifying here keeps
   * concurrent views in step without re-reading the whole table themselves.
   * @param listener - called after one write was made durable.
   * @returns the unsubscribe function.
   */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener()
  }

  /**
   * Retire every attempt a Host restart left `submitting`.
   *
   * The record keeps its `editedTranscript`, `scenarioSnapshot`, and timing
   * fields, because retrying re-evaluates the same answered turn instead of
   * asking the learner to answer again.
   */
  async recoverInterrupted(): Promise<void> {
    for (const attempt of this.list()) {
      if (attempt.status !== 'submitting') continue
      await this.table.put(attempt.id, {
        ...attempt,
        status: 'failed',
        failureReason: HOST_RESTARTED,
      })
    }
  }
}
