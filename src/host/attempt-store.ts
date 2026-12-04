/**
 * Durable Drill Attempt storage: one `storageDomain` table, opened beside the
 * deck scan, plus the startup migration that retires attempts a Host restart
 * abandoned mid-submission.
 */
import { defineDomain, domainTable, type KvTable } from '@deepseek-ai/dsh-storage-domain'
import { ATTEMPT_FAILURE_REASONS, DrillAttemptSchema, type DrillAttempt } from '../attempt/model'

/**
 * Attempt ids double as domain record keys, so they must survive as plain
 * strings. The domain name follows the storage layer's unit-name rule
 * (`/^[a-z][a-z0-9_]*$/`), which has no hyphen.
 */
export const GD_PRACTICE_DOMAIN = defineDomain({
  name: 'gd_practitioner',
  version: 1,
  tables: { attempts: domainTable<string, DrillAttempt>(DrillAttemptSchema) },
})

/** Failure label written by the startup migration. */
export const HOST_RESTARTED = ATTEMPT_FAILURE_REASONS.hostRestarted

export class AttemptStore {
  constructor(private readonly table: KvTable<string, DrillAttempt>) {}

  get(id: string): DrillAttempt | undefined {
    return this.table.get(id)
  }

  entries(): IterableIterator<[string, DrillAttempt]> {
    return this.table.entries()
  }

  /**
   * The attempt whose Coach Session this id belongs to.
   *
   * @param sessionId - a native Session id.
   * @returns the owning attempt id, or undefined for an outer host Session.
   */
  ownedBy(sessionId: string): string | undefined {
    for (const [id, attempt] of this.table.entries()) {
      if (attempt.sessionId === sessionId) return id
    }
    return undefined
  }

  put(attempt: DrillAttempt): Promise<void> {
    return this.table.put(attempt.id, attempt)
  }

  remove(id: string): Promise<boolean> {
    return this.table.delete(id)
  }

  update(id: string, change: (current: DrillAttempt) => DrillAttempt): Promise<DrillAttempt> {
    return this.table.update(id, change)
  }

  /**
   * Every attempt of one deck, newest first. Insertion order breaks ties so two
   * attempts persisted inside the same millisecond still list deterministically.
   *
   * @param deckId - deck whose history is read.
   * @returns the complete history, newest first.
   */
  history(deckId: string): DrillAttempt[] {
    const rows: Array<{ attempt: DrillAttempt; index: number }> = []
    let index = 0
    for (const [, attempt] of this.table.entries()) {
      if (attempt.deckId === deckId) rows.push({ attempt, index })
      index += 1
    }
    return rows
      .sort((left, right) => right.attempt.createdAt.localeCompare(left.attempt.createdAt) || right.index - left.index)
      .map(row => row.attempt)
  }

  /**
   * Read one bounded page of a deck's attempts, newest first.
   *
   * @param deckId - deck whose history is read.
   * @param limit - maximum rows returned.
   * @returns the bounded page, newest first.
   */
  list(deckId: string, limit: number): DrillAttempt[] {
    return this.history(deckId).slice(0, limit)
  }

  /**
   * Retire every attempt a previous Host left in `submitting`. The transcript,
   * timing metrics, and scenario snapshot stay untouched so one-click retry
   * can resume the same work.
   *
   * @param now - ISO timestamp written to `lastActiveAt`.
   * @returns the number of recovered attempts.
   */
  async recoverInterrupted(now: string): Promise<number> {
    const stale = [...this.table.entries()]
      .filter(([, attempt]) => attempt.status === 'submitting')
      .map(([id]) => id)
    for (const id of stale) {
      await this.table.update(id, attempt => ({
        ...attempt,
        status: 'failed',
        failureReason: HOST_RESTARTED,
        lastActiveAt: now,
      }))
    }
    return stale.length
  }
}
