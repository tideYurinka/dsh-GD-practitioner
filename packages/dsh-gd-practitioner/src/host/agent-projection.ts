/**
 * The Agent-facing view of the practice records: everything a `gd_practice`
 * caller may read, minus the learner's timings.
 *
 * Wait, speaking, and comprehension durations are stored for the learner's own
 * review and are dropped here, at the boundary, rather than relying on a prompt
 * to keep them out of the model's context. The deck overview is projected too,
 * because its wait metrics are the same evidence the Coach must never judge by.
 * The `@Remote` methods keep returning the complete records because the view
 * renders those timings.
 */
import type {
  AttemptDetail,
  DeckOverview,
  DeckOverviewMetrics,
  DeckOverviewScenario,
  DrillAttempt,
  DrillAttemptSummary,
  FollowUpMessage,
} from '../shared/contract.js'

/** One history row as an Agent sees it. */
export type AttemptSummaryForAgent = Omit<DrillAttemptSummary, 'waitTimeMs' | 'speakingTimeMs'>

/** One stored attempt as an Agent sees it. */
export type AttemptForAgent = Omit<
  DrillAttempt,
  'waitTimeMs' | 'speakingTimeMs' | 'comprehensionTimeMs'
>

/** One cold-read attempt with its prior conversation, as an Agent sees it. */
export interface AttemptDetailForAgent {
  attempt: AttemptForAgent
  followUps: FollowUpMessage[]
}

/** One deck overview row as an Agent sees it. */
export type DeckOverviewScenarioForAgent = Omit<DeckOverviewScenario, 'latestWaitMs'>

/** The deck-level metrics an Agent sees. */
export type DeckOverviewMetricsForAgent = Omit<DeckOverviewMetrics, 'averageWaitMs'>

/** One deck overview as an Agent sees it. */
export interface DeckOverviewForAgent extends Omit<DeckOverview, 'scenarios' | 'metrics'> {
  scenarios: DeckOverviewScenarioForAgent[]
  metrics: DeckOverviewMetricsForAgent
}

/**
 * Drop one history row's timings.
 * @param summary - the complete row the view renders.
 */
export function attemptSummaryForAgent(summary: DrillAttemptSummary): AttemptSummaryForAgent {
  const { waitTimeMs: _wait, speakingTimeMs: _speaking, ...rest } = summary
  return rest
}

/**
 * Drop one attempt's timings.
 * @param attempt - the complete stored record.
 */
export function attemptForAgent(attempt: DrillAttempt): AttemptForAgent {
  const {
    waitTimeMs: _wait,
    speakingTimeMs: _speaking,
    comprehensionTimeMs: _comprehension,
    ...rest
  } = attempt
  return rest
}

/**
 * Drop one cold read's timings.
 * @param detail - the attempt plus the follow-ups its Coach Session holds.
 */
export function attemptDetailForAgent(detail: AttemptDetail): AttemptDetailForAgent {
  return { attempt: attemptForAgent(detail.attempt), followUps: detail.followUps }
}

/**
 * Drop one deck overview's wait metrics, both the per-scenario latest wait and
 * the deck-level average.
 * @param overview - the complete overview the view renders.
 */
export function deckOverviewForAgent(overview: DeckOverview): DeckOverviewForAgent {
  const { averageWaitMs: _average, ...metrics } = overview.metrics
  return {
    ...overview,
    scenarios: overview.scenarios.map(({ latestWaitMs: _latest, ...row }) => row),
    metrics,
  }
}
