/**
 * Deck overview and source excerpt projections.
 *
 * The overview is derived from the loaded deck and its stored attempts through
 * the shared history helpers, so its ordering and metrics are the same ones the
 * browser's scenario tree renders. The excerpt is bounded so one source entry
 * can never flood an Agent's context.
 */
import {
  SOURCE_EXCERPT_MAX_CHARS,
  type DeckLoadWarning,
  type DeckOverview,
  type DeckOverviewArchived,
  type DeckOverviewScenario,
  type DeckSummary,
  type DrillAttemptSummary,
  type SourceExcerpt,
} from '../shared/contract.js'
import {
  archivedHistory,
  average,
  averageWaitOf,
  historyByScenario,
  recentScores,
  type ScenarioHistory,
} from '../shared/attempt-history.js'
import type { ScenarioDeck } from './schemas.js'

/** One scenario row with the history derived from its attempts. */
function scenarioRow(
  ref: DeckSummary['scenarios'][number],
  history: ScenarioHistory | undefined,
): DeckOverviewScenario {
  return {
    id: ref.id,
    order: ref.order,
    title: ref.title,
    stage: ref.stage,
    likelihood: ref.likelihood,
    attempts: history?.attempts.length ?? 0,
    completed: history?.completed ?? 0,
    ...history?.score === undefined ? {} : { latestScore: history.score },
    ...history?.latest === undefined ? {} : { latestWaitMs: history.latest.waitTimeMs },
  }
}

/**
 * Derive one deck's practice state from its cards and their attempt history.
 * @param deck - the deck as the loader read it.
 * @param attempts - that deck's attempts, read from the same window the browser tree follows.
 * @param warnings - the load problems reported for this deck's files.
 * @returns the overview an Agent reads.
 */
export function buildDeckOverview(
  deck: DeckSummary,
  attempts: readonly DrillAttemptSummary[],
  warnings: readonly DeckLoadWarning[],
): DeckOverview {
  const histories = historyByScenario(attempts)
  const scenarios = deck.scenarios.map(ref => scenarioRow(ref, histories.get(ref.id)))
  return {
    deckId: deck.id,
    title: deck.title,
    cardLanguage: deck.cardLanguage,
    strictExamLanguage: deck.strictExamLanguage,
    maxTotalScore: deck.rubric?.maxTotalScore ?? null,
    stages: deck.stages,
    scenarios,
    archived: archivedHistory(new Set(deck.scenarios.map(scenario => scenario.id)), attempts)
      .map(group => ({
        scenarioId: group.scenarioId,
        title: group.title,
        attempts: group.attempts.length,
      } satisfies DeckOverviewArchived)),
    warnings: [...warnings],
    metrics: {
      practiced: scenarios.filter(scenario => scenario.completed > 0).length,
      averageWaitMs: averageWaitOf(attempts),
      recentAverageScore: average(recentScores(attempts)),
    },
  }
}

/**
 * Render one source-catalog entry as bounded descriptive text.
 * @param deckId - deck the entry belongs to.
 * @param entry - the catalog entry.
 * @returns the excerpt plus whether it was cut at the character limit.
 */
export function buildSourceExcerpt(
  deckId: string,
  entry: ScenarioDeck['sourceCatalog'][number],
): SourceExcerpt {
  const lines = [entry.label]
  if (entry.spokenCitation !== undefined) lines.push(`Spoken citation: ${entry.spokenCitation}`)
  if (entry.a4Legend !== undefined) lines.push(`A4 legend: ${entry.a4Legend}`)
  if (entry.verificationNote !== undefined) lines.push(`Verification note: ${entry.verificationNote}`)
  const text = lines.join('\n')
  const truncated = text.length > SOURCE_EXCERPT_MAX_CHARS
  return {
    deckId,
    sourceId: entry.id,
    tag: entry.tag,
    kind: entry.kind,
    label: entry.label,
    excerpt: truncated ? text.slice(0, SOURCE_EXCERPT_MAX_CHARS) : text,
    truncated,
  }
}
