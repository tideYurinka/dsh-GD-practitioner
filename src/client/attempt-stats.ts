/**
 * Left-tree derivations: attempt scores, per-scenario progress, the overview
 * strip, the four sort modes, and the practiced filter. Everything is derived
 * from `DrillAttempt` records in memory so no stats table can drift.
 */
import type { DrillAttempt } from '../attempt/model'
import type { ScenarioSummary } from '../deck/view'

/** In-group orderings offered above the Scenario Tree. */
export const ATTEMPT_SORT_MODES = ['likelihood', 'weakest', 'recent', 'order'] as const
export type AttemptSortMode = typeof ATTEMPT_SORT_MODES[number]

/** Everything the tree shows about one Scenario Card's practice history. */
export interface ScenarioProgress {
  /** Attempts recorded for the card, whatever their status. */
  attemptCount: number
  /** Attempts whose Coach review finished. */
  completedCount: number
  /** Total rubric score of the newest completed attempt. */
  latestScore?: number
  /** Wait time of the newest attempt. */
  latestWaitMs?: number
  /** Creation stamp of the newest attempt, used by the recent ordering. */
  lastPracticedAt?: string
  /** Practiced means at least one completed attempt exists. */
  practiced: boolean
}

/** The three-metric readiness strip above the tree. */
export interface OverviewMetrics {
  practiced: number
  total: number
  averageWaitMs?: number
  recentAverageScore?: number
}

/** How many completed attempts the "recent" score averages. */
const RECENT_SCORE_WINDOW = 5

/** Score bands shared by the overview strip and the pie-chart icons. */
const GREEN_RATIO = 0.8
const AMBER_RATIO = 0.6

/** Fastest acceptable reaction for the overview cue. */
const FAST_WAIT_MS = 2000

/**
 * Total rubric score of a completed attempt. The Coach fills one score per
 * rubric dimension, so the attempt total is their sum; anything unfinished or
 * unscored has no total yet.
 *
 * @param attempt - stored attempt record.
 * @returns the total score, or `undefined` when the attempt has none.
 */
export function attemptScore(attempt: DrillAttempt): number | undefined {
  if (attempt.status !== 'completed' || attempt.evaluation === undefined) return undefined
  const scores = attempt.evaluation.dimensions
    .map(dimension => dimension.score)
    .filter((score): score is number => score !== undefined)
  if (scores.length === 0) return undefined
  return scores.reduce((total, score) => total + score, 0)
}

/**
 * Newest-first copy of one scenario's attempts.
 *
 * @param attempts - attempts of the deck.
 * @param scenarioId - card whose history is selected.
 * @returns that card's attempts, newest first.
 */
export function attemptsForScenario(attempts: readonly DrillAttempt[], scenarioId: string): DrillAttempt[] {
  return attempts
    .filter(attempt => attempt.scenarioId === scenarioId)
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
}

/**
 * Derive per-scenario progress. Attempts whose Scenario Card is gone are not
 * represented: they belong to the Archived Scenarios group instead.
 *
 * @param attempts - attempts of the deck.
 * @param scenarioIds - ids of the cards currently on disk.
 * @returns progress keyed by scenario id.
 */
export function progressByScenario(
  attempts: readonly DrillAttempt[],
  scenarioIds: readonly string[],
): Map<string, ScenarioProgress> {
  const progress = new Map<string, ScenarioProgress>()
  for (const scenarioId of scenarioIds) {
    const rows = attemptsForScenario(attempts, scenarioId)
    const completed = rows.filter(attempt => attempt.status === 'completed')
    const newest = rows[0]
    const newestCompleted = completed[0]
    const latestScore = newestCompleted === undefined ? undefined : attemptScore(newestCompleted)
    progress.set(scenarioId, {
      attemptCount: rows.length,
      completedCount: completed.length,
      ...latestScore === undefined ? {} : { latestScore },
      ...newest === undefined ? {} : { latestWaitMs: newest.waitTimeMs, lastPracticedAt: newest.createdAt },
      practiced: completed.length > 0,
    })
  }
  return progress
}

/**
 * Derive the overview strip: how many cards are practiced, the average reaction
 * time over the deck's attempts, and the average total score of the five newest
 * completed attempts.
 *
 * @param scenarios - cards currently on disk.
 * @param progress - per-scenario progress from {@link progressByScenario}.
 * @param attempts - attempts of the deck.
 * @returns the three overview metrics.
 */
export function overviewMetrics(
  scenarios: readonly ScenarioSummary[],
  progress: ReadonlyMap<string, ScenarioProgress>,
  attempts: readonly DrillAttempt[],
): OverviewMetrics {
  const practiced = scenarios.filter(scenario => progress.get(scenario.id)?.practiced === true).length
  const waits = attempts.map(attempt => attempt.waitTimeMs)
  const averageWaitMs = waits.length === 0
    ? undefined
    : Math.round(waits.reduce((total, wait) => total + wait, 0) / waits.length)
  const recent = [...attempts]
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
    .map(attemptScore)
    .filter((score): score is number => score !== undefined)
    .slice(0, RECENT_SCORE_WINDOW)
  const recentAverageScore = recent.length === 0
    ? undefined
    : recent.reduce((total, score) => total + score, 0) / recent.length
  return {
    practiced,
    total: scenarios.length,
    ...averageWaitMs === undefined ? {} : { averageWaitMs },
    ...recentAverageScore === undefined ? {} : { recentAverageScore },
  }
}

/** Two-band cue for the average wait metric. */
export function averageWaitTone(ms: number): 'green' | 'amber' {
  return ms <= FAST_WAIT_MS ? 'green' : 'amber'
}

/** Fraction of the deck rubric an attempt earned, clamped into `[0, 1]`. */
export function scoreRatio(score: number, maxTotalScore: number): number {
  return Math.min(1, Math.max(0, score / maxTotalScore))
}

/** Pie-chart colour for one earned ratio. */
export function scoreTone(ratio: number): 'green' | 'amber' | 'red' {
  if (ratio >= GREEN_RATIO) return 'green'
  if (ratio >= AMBER_RATIO) return 'amber'
  return 'red'
}

/**
 * Order the cards of one stage. The recorded stamp and score make the order
 * stable and independent of the deck file order, except in the two modes that
 * are explicitly about the deck: `likelihood` (tie-broken by card order) and
 * `order`.
 *
 * @param scenarios - cards of one stage.
 * @param mode - selected ordering.
 * @param progress - per-scenario progress.
 * @returns a new ordered array.
 */
export function sortScenarios(
  scenarios: readonly ScenarioSummary[],
  mode: AttemptSortMode,
  progress: ReadonlyMap<string, ScenarioProgress>,
): ScenarioSummary[] {
  const byOrder = (left: ScenarioSummary, right: ScenarioSummary): number => left.order - right.order
  const rows = [...scenarios]
  switch (mode) {
    case 'likelihood':
      return rows.sort((left, right) => right.likelihood - left.likelihood || byOrder(left, right))
    case 'order':
      return rows.sort(byOrder)
    case 'recent':
      return rows.sort((left, right) => {
        const leftAt = progress.get(left.id)?.lastPracticedAt
        const rightAt = progress.get(right.id)?.lastPracticedAt
        if (leftAt === undefined || rightAt === undefined) {
          if (leftAt !== rightAt) return leftAt === undefined ? 1 : -1
          return byOrder(left, right)
        }
        return rightAt.localeCompare(leftAt) || byOrder(left, right)
      })
    case 'weakest':
      return rows.sort((left, right) => {
        const leftEntry = progress.get(left.id)
        const rightEntry = progress.get(right.id)
        const leftPracticed = leftEntry?.practiced === true
        const rightPracticed = rightEntry?.practiced === true
        if (leftPracticed !== rightPracticed) return leftPracticed ? 1 : -1
        if (!leftPracticed) return byOrder(left, right)
        // A card whose newest review carried no score is the least known, so it
        // sorts before a scored one instead of pretending to be strong.
        const leftScore = leftEntry?.latestScore
        const rightScore = rightEntry?.latestScore
        if (leftScore !== rightScore) {
          if (leftScore === undefined) return -1
          if (rightScore === undefined) return 1
          if (leftScore !== rightScore) return leftScore - rightScore
        }
        const waitDelta = (rightEntry?.latestWaitMs ?? 0) - (leftEntry?.latestWaitMs ?? 0)
        return waitDelta !== 0 ? waitDelta : byOrder(left, right)
      })
  }
}

/**
 * Drop practiced cards when the filter is on, but never the card being viewed:
 * a just-finished card has to stay put until the student navigates away.
 *
 * @param scenarios - already ordered cards.
 * @param progress - per-scenario progress.
 * @param hidePracticed - whether the filter is on.
 * @param activeScenarioId - card currently open on the right.
 * @returns the cards the tree and arrow navigation may visit.
 */
export function visibleScenarios(
  scenarios: readonly ScenarioSummary[],
  progress: ReadonlyMap<string, ScenarioProgress>,
  hidePracticed: boolean,
  activeScenarioId: string | undefined,
): ScenarioSummary[] {
  if (!hidePracticed) return [...scenarios]
  return scenarios.filter(scenario =>
    scenario.id === activeScenarioId || progress.get(scenario.id)?.practiced !== true)
}

/**
 * Render a stored ISO stamp as a stable minute-precision label.
 *
 * @param iso - `createdAt`/`lastActiveAt` value.
 * @returns `YYYY-MM-DD HH:mm`.
 */
export function formatTimestamp(iso: string): string {
  return iso.slice(0, 16).replace('T', ' ')
}
