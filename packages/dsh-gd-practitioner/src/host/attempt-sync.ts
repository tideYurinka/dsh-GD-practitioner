/**
 * The scenario tree's attempt data: bounded summaries derived from the stored
 * attempts, plus the change stream concurrent views follow.
 *
 * Nothing here is stored twice: the overview metrics, per-scenario stats, and
 * archived grouping are all recomputed from these records in memory (ADR-0001).
 */
import {
  ATTEMPT_WINDOW_LIMIT,
  type DrillAttempt,
  type DrillAttemptSummary,
  type DrillStoreEvent,
} from '../shared/contract.js'
import type { AttemptStore } from './attempt-store.js'
import { ChangeSignal } from './change-signal.js'

/** Attempts one listing carries when the caller names no window. */
export const ATTEMPT_DEFAULT_LIMIT = 20

/** Sum the rubric dimensions the coach scored, if it scored any. */
export function totalScoreOf(attempt: DrillAttempt): number | undefined {
  const dimensions = attempt.evaluation?.dimensions
  if (dimensions === undefined) return undefined
  let scored = 0
  let found = false
  for (const dimension of dimensions) {
    if (dimension.score === undefined) continue
    found = true
    scored += dimension.score
  }
  return found ? scored : undefined
}

/** Strip one stored attempt down to the fields a history row renders. */
export function summarizeAttempt(attempt: DrillAttempt): DrillAttemptSummary {
  const totalScore = totalScoreOf(attempt)
  return {
    id: attempt.id,
    scenarioId: attempt.scenarioId,
    status: attempt.status,
    createdAt: attempt.createdAt,
    lastActiveAt: attempt.lastActiveAt,
    waitTimeMs: attempt.waitTimeMs,
    speakingTimeMs: attempt.speakingTimeMs,
    title: attempt.scenarioSnapshot.title,
    ...totalScore === undefined ? {} : { totalScore },
  }
}

/** Newest attempt first, so the tree's Level 2 rows are reverse-chronological. */
function newestFirst(left: DrillAttemptSummary, right: DrillAttemptSummary): number {
  return right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id)
}

/**
 * One deck's attempt history as its tree needs it, and the notification both
 * `reloadDecks` and every attempt write feed.
 */
export class AttemptSync {
  private readonly changes = new ChangeSignal()
  private reloadVersion = 0
  private readonly unsubscribe: () => void

  /**
   * Follow every attempt write through the store.
   * @param store - the plugin's only path to the attempts table.
   */
  constructor(private readonly store: AttemptStore) {
    this.unsubscribe = store.subscribe(() => { this.bump() })
  }

  /** Stop observing the store. */
  dispose(): void {
    this.unsubscribe()
  }

  /** The bounded attempt summaries of one deck, newest first. */
  list(deckId: string, limit = ATTEMPT_DEFAULT_LIMIT): DrillAttemptSummary[] {
    const window = Number.isFinite(limit) && limit > 0
      ? Math.min(Math.floor(limit), ATTEMPT_WINDOW_LIMIT)
      : ATTEMPT_DEFAULT_LIMIT
    return this.store.list()
      .filter(attempt => attempt.deckId === deckId)
      .map(summarizeAttempt)
      .sort(newestFirst)
      .slice(0, window)
  }

  /** How many attempts the deck has stored, beyond any listing window. */
  count(deckId: string): number {
    return this.store.list().filter(attempt => attempt.deckId === deckId).length
  }

  /** Tell followers the deck was re-read from disk. */
  reloaded(): void {
    this.reloadVersion += 1
    this.bump()
  }

  /**
   * Stream one deck's tree state until the caller drops the signal.
   *
   * Every wake yields a fresh snapshot, so a subscriber that missed the moment
   * of a change still converges; each reload notice is delivered once per
   * subscriber.
   * @param deckId - deck the tree shows.
   * @param signal - subscriber lifetime.
   * @returns snapshots and reload notices.
   */
  async *follow(deckId: string, signal: AbortSignal): AsyncIterable<DrillStoreEvent> {
    let seenReloads = this.reloadVersion
    while (!signal.aborted) {
      const version = this.changes.current
      yield { kind: 'attempts', deckId, attempts: this.list(deckId, ATTEMPT_WINDOW_LIMIT) }
      if (seenReloads !== this.reloadVersion) {
        seenReloads = this.reloadVersion
        yield { kind: 'reload', deckId }
      }
      await this.changes.wait(version, signal)
    }
  }

  private bump(): void {
    this.changes.bump()
  }
}
