/**
 * Everything the scenario tree shows, derived in memory from the stored
 * Drill Attempts and the loaded deck: the overview metrics, the per-scenario
 * stats, the four in-group sort orders, the practiced-card filter, and the
 * archived group of scenarios that left the disk.
 */
import type {
  DeckSummary,
  DrillAttemptSummary,
  ScenarioRef,
  StageView,
} from '../../shared/contract.js'

/** In-group sort orders of the scenario tree. */
export type SortMode = 'likelihood' | 'weakest' | 'recent' | 'order'

/** The four orders in the switcher's display order. */
export const SORT_MODES: readonly SortMode[] = ['likelihood', 'weakest', 'recent', 'order']

/** Wait time at or below this is on pace; above it the metric turns amber. */
export const WAIT_GREEN_MAX_MS = 2_000
/** How many recent completed attempts the score metric averages. */
export const RECENT_SCORE_WINDOW = 5

/** One scenario's history, newest first. */
export interface ScenarioStat {
  attempts: DrillAttemptSummary[]
  /** Most recent attempt, whatever its status. */
  latest: DrillAttemptSummary | undefined
  /** Score of the most recent evaluated attempt; a pending retry never erases it. */
  score: number | undefined
  /** Attempts that were evaluated, which is what "practiced" means. */
  completed: number
  practiced: boolean
}

/** A scenario without any stored attempt. */
function emptyStat(): ScenarioStat {
  return { attempts: [], latest: undefined, score: undefined, completed: 0, practiced: false }
}

/** A scenario row with its derived history. */
export interface TreeScenario {
  ref: ScenarioRef
  stat: ScenarioStat
}

/** One stage group of the tree. */
export interface StageGroup {
  stage: StageView
  rows: TreeScenario[]
}

/** A scenario whose card file left the deck but whose attempts remain. */
export interface ArchivedScenario {
  scenarioId: string
  title: string
  attempts: DrillAttemptSummary[]
}

/** The three metrics at the top of the tree. */
export interface TreeOverview {
  practiced: number
  total: number
  /** Mean wait of the completed attempts; `null` before the first one. */
  averageWaitMs: number | null
  /** Mean total score of the latest attempts; `null` before the first evaluation. */
  recentAverageScore: number | null
  /** The deck's scale, so a score is never compared against a hardcoded maximum. */
  maxTotalScore: number | null
}

/** The complete tree state one render consumes. */
export interface TreeDerivation {
  groups: StageGroup[]
  /** Level 1 rows in navigation order: stage by stage, sorted inside each group. */
  visible: TreeScenario[]
  archived: ArchivedScenario[]
  overview: TreeOverview
}

/** Options that shape the derivation. */
export interface TreeOptions {
  sort: SortMode
  hidePracticed: boolean
  /** The drilled scenario stays visible even when it is practiced. */
  activeScenarioId: string | null
}

/** Newest attempt first, the order the Level 2 rows and every average read in. */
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

/** Group one deck's attempts by the scenario they belong to, newest first. */
function statsByScenario(attempts: readonly DrillAttemptSummary[]): Map<string, ScenarioStat> {
  const grouped = new Map<string, ScenarioStat>()
  for (const attempt of attempts) {
    const current = grouped.get(attempt.scenarioId) ?? emptyStat()
    current.attempts.push(attempt)
    if (attempt.status === 'completed') current.completed += 1
    current.practiced = current.completed > 0
    grouped.set(attempt.scenarioId, current)
  }
  for (const stat of grouped.values()) {
    stat.attempts.sort(newestFirst)
    stat.latest = stat.attempts[0]
    stat.score = newestScore(stat.attempts)
  }
  return grouped
}

function latestScore(row: TreeScenario): number {
  return row.stat.score ?? Number.MAX_SAFE_INTEGER
}

function latestWait(row: TreeScenario): number {
  return row.stat.latest?.waitTimeMs ?? 0
}

/** The comparator of one sort order; `order` breaks every remaining tie. */
function comparator(sort: SortMode): (left: TreeScenario, right: TreeScenario) => number {
  const byOrder = (left: TreeScenario, right: TreeScenario): number =>
    left.ref.order - right.ref.order || left.ref.id.localeCompare(right.ref.id)
  switch (sort) {
    case 'likelihood':
      return (left, right) =>
        right.ref.likelihood - left.ref.likelihood || byOrder(left, right)
    case 'weakest':
      return (left, right) => {
        if (left.stat.practiced !== right.stat.practiced) return left.stat.practiced ? 1 : -1
        if (!left.stat.practiced) return byOrder(left, right)
        return latestScore(left) - latestScore(right)
          || latestWait(right) - latestWait(left)
          || byOrder(left, right)
      }
    case 'recent':
      return (left, right) => {
        if (left.stat.practiced !== right.stat.practiced) return left.stat.practiced ? 1 : -1
        if (!left.stat.practiced) return byOrder(left, right)
        const leftAt = left.stat.latest?.lastActiveAt ?? ''
        const rightAt = right.stat.latest?.lastActiveAt ?? ''
        return rightAt.localeCompare(leftAt) || byOrder(left, right)
      }
    case 'order':
      return byOrder
  }
}

function average(values: readonly number[]): number | null {
  if (values.length === 0) return null
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

/** Overview metrics, recomputed from the same records the tree renders. */
function overviewOf(
  deck: DeckSummary,
  attempts: readonly DrillAttemptSummary[],
  stats: ReadonlyMap<string, ScenarioStat>,
): TreeOverview {
  const practiced = deck.scenarios.filter(scenario =>
    stats.get(scenario.id)?.practiced === true).length
  const completed = attempts.filter(attempt => attempt.status === 'completed')
  const scored = completed
    .filter(attempt => attempt.totalScore !== undefined)
    .sort(newestFirst)
    .slice(0, RECENT_SCORE_WINDOW)
  return {
    practiced,
    total: deck.scenarios.length,
    averageWaitMs: average(completed.map(attempt => attempt.waitTimeMs)),
    recentAverageScore: average(scored.map(attempt => attempt.totalScore ?? 0)),
    maxTotalScore: deck.rubric?.maxTotalScore ?? null,
  }
}

/** Group attempts whose scenario is no longer on disk, most recent first. */
function archivedOf(
  deck: DeckSummary,
  attempts: readonly DrillAttemptSummary[],
): ArchivedScenario[] {
  const known = new Set(deck.scenarios.map(scenario => scenario.id))
  const groups = new Map<string, ArchivedScenario>()
  for (const attempt of attempts) {
    if (known.has(attempt.scenarioId)) continue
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

/**
 * Derive the whole tree for one deck.
 * @param deck - the active deck, or `null` before one is chosen.
 * @param attempts - that deck's attempt summaries, newest first.
 * @param options - sort, filter, and the drilled scenario.
 * @returns the groups, navigation order, archived scenarios, and metrics.
 */
export function deriveTree(
  deck: DeckSummary | null,
  attempts: readonly DrillAttemptSummary[],
  options: TreeOptions,
): TreeDerivation {
  const empty: TreeDerivation = {
    groups: [],
    visible: [],
    archived: [],
    overview: { practiced: 0, total: 0, averageWaitMs: null, recentAverageScore: null, maxTotalScore: null },
  }
  if (deck === null) return empty
  const stats = statsByScenario(attempts)
  const compare = comparator(options.sort)
  const groups = deck.stages
    .map(stage => ({
      stage,
      rows: deck.scenarios
        .filter(scenario => scenario.stage === stage.id)
        .map(ref => ({ ref, stat: stats.get(ref.id) ?? emptyStat() }))
        .filter(row => !options.hidePracticed
          || !row.stat.practiced
          || row.ref.id === options.activeScenarioId)
        .sort(compare),
    }))
    .filter(group => group.rows.length > 0)
  return {
    groups,
    visible: groups.flatMap(group => group.rows),
    archived: archivedOf(deck, attempts),
    overview: overviewOf(deck, attempts, stats),
  }
}

/** Whether a score is on pace, needs work, or is below the amber band. */
export type ScoreBand = 'green' | 'amber' | 'red'

/** The colour band of one score against the deck's own maximum. */
export function scoreBand(score: number, maxTotalScore: number): ScoreBand {
  const share = maxTotalScore > 0 ? score / maxTotalScore : 0
  if (share >= 0.8) return 'green'
  if (share >= 0.6) return 'amber'
  return 'red'
}

/** Whether the metric is on the two-second pace the acceptance asks for. */
export function waitBand(averageWaitMs: number): 'green' | 'amber' {
  return averageWaitMs <= WAIT_GREEN_MAX_MS ? 'green' : 'amber'
}

/** Seconds text shared by the timer-like readouts: one decimal, no unit. */
export function secondsText(ms: number): string {
  return (ms / 1000).toFixed(1)
}

/** One decimal for an average score; a sum renders as its integer value. */
export function scoreText(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1)
}
