/**
 * Attempt-derived history and metrics.
 *
 * Two callers read the same stored attempts: the browser's scenario tree and
 * the Host's deck overview (which the `gd_practice` Agent tool returns). Keeping
 * the ordering, scoring, and averaging here is what makes their numbers the same
 * rather than merely similar.
 */
import { RECENT_SCORE_WINDOW, type DrillAttemptSummary } from './contract.js'

/** One scenario's history, newest first. */
export interface ScenarioHistory {
  attempts: DrillAttemptSummary[]
  /** Most recent attempt, whatever its status. */
  latest: DrillAttemptSummary | undefined
  /** Score of the most recent evaluated attempt; a pending retry never erases it. */
  score: number | undefined
  /** Attempts that were evaluated, which is what "practiced" means. */
  completed: number
  practiced: boolean
}

/** A scenario whose card left the deck but whose attempts remain. */
export interface ArchivedHistory {
  scenarioId: string
  /** Title as the oldest visible attempt recorded it. */
  title: string
  attempts: DrillAttemptSummary[]
}

/** Newest attempt first, the order every history and average reads in. */
export function newestFirst(left: DrillAttemptSummary, right: DrillAttemptSummary): number {
  return right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id)
}

/** Score of the newest evaluated attempt in one history, if any. */
export function newestScore(attempts: readonly DrillAttemptSummary[]): number | undefined {
  for (const attempt of attempts) {
    if (attempt.totalScore !== undefined) return attempt.totalScore
  }
  return undefined
}

/** Mean of the given values, or `null` when there is none. */
export function average(values: readonly number[]): number | null {
  if (values.length === 0) return null
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

/** Whether an attempt was evaluated and scored, which narrows out unscored ones. */
function scored(attempt: DrillAttemptSummary): attempt is DrillAttemptSummary & { totalScore: number } {
  return attempt.status === 'completed' && attempt.totalScore !== undefined
}

/** Group one deck's attempts by the scenario they belong to, newest first. */
export function historyByScenario(
  attempts: readonly DrillAttemptSummary[],
): Map<string, ScenarioHistory> {
  const grouped = new Map<string, ScenarioHistory>()
  for (const attempt of attempts) {
    const history = grouped.get(attempt.scenarioId) ?? {
      attempts: [],
      latest: undefined,
      score: undefined,
      completed: 0,
      practiced: false,
    }
    history.attempts.push(attempt)
    if (attempt.status === 'completed') history.completed += 1
    history.practiced = history.completed > 0
    grouped.set(attempt.scenarioId, history)
  }
  for (const history of grouped.values()) {
    history.attempts.sort(newestFirst)
    history.latest = history.attempts[0]
    history.score = newestScore(history.attempts)
  }
  return grouped
}

/** Scores of the newest evaluated attempts, which is what the score metric averages. */
export function recentScores(attempts: readonly DrillAttemptSummary[]): number[] {
  return attempts
    .filter(scored)
    .sort(newestFirst)
    .slice(0, RECENT_SCORE_WINDOW)
    .map(attempt => attempt.totalScore)
}

/** Mean wait of the evaluated attempts; `null` before the first one. */
export function averageWaitOf(attempts: readonly DrillAttemptSummary[]): number | null {
  return average(attempts
    .filter(attempt => attempt.status === 'completed')
    .map(attempt => attempt.waitTimeMs))
}

/**
 * Group attempts whose Scenario Card is gone, newest group first.
 * @param knownScenarioIds - ids the deck still holds.
 * @param attempts - the deck's attempt summaries.
 */
export function archivedHistory(
  knownScenarioIds: ReadonlySet<string>,
  attempts: readonly DrillAttemptSummary[],
): ArchivedHistory[] {
  const groups = new Map<string, ArchivedHistory>()
  for (const attempt of attempts) {
    if (knownScenarioIds.has(attempt.scenarioId)) continue
    const group = groups.get(attempt.scenarioId) ?? {
      scenarioId: attempt.scenarioId,
      title: attempt.title,
      attempts: [],
    }
    group.attempts.push(attempt)
    groups.set(attempt.scenarioId, group)
  }
  const archived = [...groups.values()]
  for (const group of archived) group.attempts.sort(newestFirst)
  return archived.sort((left, right) => {
    const leftAt = left.attempts[0]?.createdAt ?? ''
    const rightAt = right.attempts[0]?.createdAt ?? ''
    return rightAt.localeCompare(leftAt)
  })
}
