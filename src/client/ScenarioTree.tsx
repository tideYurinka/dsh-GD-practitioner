/**
 * Left Scenario Tree: the readiness overview, the in-group ordering and
 * practiced filter, the two-level scenario/attempt list with pie-chart score
 * icons, the Archived Scenarios group, and the delete confirmation modal.
 *
 * Ordering and the practiced filter are owned by the view, because arrow
 * navigation has to walk exactly the rows this tree renders.
 */
import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { DrillAttempt } from '../attempt/model'
import type { ScenarioSummary, StageView } from '../deck/view'
import {
  ATTEMPT_SORT_MODES,
  attemptsForScenario,
  attemptScore,
  averageWaitTone,
  formatTimestamp,
  type AttemptSortMode,
  type OverviewMetrics,
  type ScenarioProgress,
} from './attempt-stats'
import { ConfirmDialog } from './confirm-dialog'
import { formatSpeaking, formatWait } from './drill'
import { NS, type ViewKey } from './locale'
import { ScorePie } from './score-pie'
import styles from './ScenarioDrillView.module.css'

/** One deck stage with the cards that survived the current filter. */
export interface StageGroup {
  stage: StageView
  scenarios: ScenarioSummary[]
}

export interface ScenarioTreeProps {
  groups: readonly StageGroup[]
  attempts: readonly DrillAttempt[]
  progress: ReadonlyMap<string, ScenarioProgress>
  metrics: OverviewMetrics
  maxTotalScore: number
  activeScenarioId?: string
  sortMode: AttemptSortMode
  hidePracticed: boolean
  onSortChange: (mode: AttemptSortMode) => void
  onHidePracticedChange: (hide: boolean) => void
  onSelectScenario: (scenarioId: string) => void
  /** Hand a historical attempt to the right pane; playback itself lives there. */
  onOpenAttempt?: (attemptId: string) => void
  onDeleteAttempt?: (attemptId: string) => Promise<void>
  t: PropsLocale<typeof NS>['t']
}

export function ScenarioTree({
  groups,
  attempts,
  progress,
  metrics,
  maxTotalScore,
  activeScenarioId,
  sortMode,
  hidePracticed,
  onSortChange,
  onHidePracticedChange,
  onSelectScenario,
  onOpenAttempt,
  onDeleteAttempt,
  t,
}: ScenarioTreeProps): ReactNode {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())
  const [archivedOpen, setArchivedOpen] = useState(false)
  const [pendingDelete, setPendingDelete] = useState<DrillAttempt | undefined>()

  // The card on the right starts expanded; the student can still collapse it.
  useEffect(() => {
    if (activeScenarioId === undefined) return
    setExpanded(current => current.has(activeScenarioId) ? current : new Set(current).add(activeScenarioId))
  }, [activeScenarioId])

  const toggle = (scenarioId: string): void => {
    setExpanded((current) => {
      const next = new Set(current)
      if (next.has(scenarioId)) next.delete(scenarioId)
      else next.add(scenarioId)
      return next
    })
  }

  const known = new Set(progress.keys())
  const archived = attempts.filter(attempt => !known.has(attempt.scenarioId))
  const waitValue = metrics.averageWaitMs === undefined ? '—' : formatWait(metrics.averageWaitMs)
  const scoreValue = metrics.recentAverageScore === undefined
    ? '—'
    : `${metrics.recentAverageScore.toFixed(1)}/${maxTotalScore}`

  return (
    <>
      <div className={styles.overviewStrip} data-testid="gd-overview">
        <span className={styles.metric} data-testid="gd-metric-practiced">
          {t('tree.overview.practiced', { practiced: metrics.practiced, total: metrics.total })}
        </span>
        <span
          className={styles.metric}
          data-testid="gd-metric-wait"
          data-tone={metrics.averageWaitMs === undefined ? undefined : averageWaitTone(metrics.averageWaitMs)}
        >
          {t('tree.overview.wait', { value: waitValue })}
        </span>
        <span className={styles.metric} data-testid="gd-metric-score">
          {t('tree.overview.score', { value: scoreValue })}
        </span>
      </div>

      <div className={styles.treeControls}>
        <label className={styles.controlLabel} htmlFor="gd-scenario-sort">{t('tree.sort')}</label>
        <select
          id="gd-scenario-sort"
          className={styles.deckSelect}
          value={sortMode}
          onChange={(event) => { onSortChange(event.target.value as AttemptSortMode) }}
        >
          {ATTEMPT_SORT_MODES.map(mode => (
            <option key={mode} value={mode}>{t(`tree.sort.${mode}` as ViewKey)}</option>
          ))}
        </select>
        <label className={styles.hideToggle}>
          <input
            type="checkbox"
            checked={hidePracticed}
            onChange={(event) => { onHidePracticedChange(event.target.checked) }}
          />
          {t('tree.hidePracticed')}
        </label>
      </div>

      {groups.map(group => (
        <section key={group.stage.id} className={styles.stageGroup}>
          <h3 className={styles.stageTitle}>{group.stage.label}</h3>
          <ul className={styles.scenarioList}>
            {group.scenarios.map((scenario) => {
              const entry = progress.get(scenario.id)
              const rows = attemptsForScenario(attempts, scenario.id)
              const open = expanded.has(scenario.id)
              const score = entry?.latestScore
              return (
                <li
                  key={scenario.id}
                  className={styles.treeItem}
                  data-testid="gd-tree-row"
                  data-scenario-id={scenario.id}
                >
                  <div className={styles.scenarioRow}>
                    {rows.length === 0
                      ? <span className={styles.expandSpacer} aria-hidden="true" />
                      : (
                        <button
                          type="button"
                          className={styles.expandButton}
                          aria-expanded={open}
                          aria-label={open ? t('tree.collapse') : t('tree.expand')}
                          onClick={() => { toggle(scenario.id) }}
                        >
                          {open ? '▾' : '▸'}
                        </button>
                      )}
                    <ScorePie
                      practiced={entry?.practiced === true}
                      score={score}
                      maxTotalScore={maxTotalScore}
                      label={entry?.practiced !== true
                        ? t('tree.scoreIconEmpty')
                        : score === undefined
                          ? t('tree.scoreUnscored')
                          : t('tree.scoreIcon', { score, max: maxTotalScore })}
                    />
                    <button
                      type="button"
                      className={styles.scenarioButton}
                      aria-current={scenario.id === activeScenarioId ? 'true' : undefined}
                      onClick={() => { onSelectScenario(scenario.id) }}
                    >
                      <span className={styles.scenarioTitle}>{scenario.title}</span>
                      <span className={styles.scenarioMeta}>
                        {scenarioMeta(scenario, entry, maxTotalScore, t)}
                      </span>
                    </button>
                  </div>
                  {open
                    ? (
                      <ul className={styles.attemptList}>
                        {rows.map(attempt => (
                          <AttemptRow
                            key={attempt.id}
                            attempt={attempt}
                            title={formatTimestamp(attempt.createdAt)}
                            maxTotalScore={maxTotalScore}
                            onOpen={onOpenAttempt}
                            onDelete={onDeleteAttempt === undefined ? undefined : () => { setPendingDelete(attempt) }}
                            t={t}
                          />
                        ))}
                      </ul>
                    )
                    : null}
                </li>
              )
            })}
          </ul>
        </section>
      ))}

      {archived.length > 0
        ? (
          <section className={styles.archivedGroup}>
            <button
              type="button"
              className={styles.archivedToggle}
              aria-expanded={archivedOpen}
              onClick={() => { setArchivedOpen(open => !open) }}
            >
              {archivedOpen
                ? t('tree.archived.hide')
                : t('tree.archived', { count: archived.length })}
            </button>
            {archivedOpen
              ? (
                <ul className={styles.attemptList}>
                  {archived.map(attempt => (
                    <AttemptRow
                      key={attempt.id}
                      attempt={attempt}
                      title={attempt.scenarioSnapshot.title}
                      stamp={formatTimestamp(attempt.createdAt)}
                      maxTotalScore={maxTotalScore}
                      onOpen={onOpenAttempt}
                      onDelete={onDeleteAttempt === undefined ? undefined : () => { setPendingDelete(attempt) }}
                      t={t}
                    />
                  ))}
                </ul>
              )
              : null}
          </section>
        )
        : null}

      {pendingDelete !== undefined
        ? (
          <ConfirmDialog
            title={t('tree.delete.title')}
            message={t('tree.delete.message')}
            confirmLabel={t('tree.delete.confirm')}
            cancelLabel={t('tree.delete.cancel')}
            onCancel={() => { setPendingDelete(undefined) }}
            onConfirm={() => {
              const attemptId = pendingDelete.id
              setPendingDelete(undefined)
              void onDeleteAttempt?.(attemptId)
            }}
          />
        )
        : null}
    </>
  )
}

function scenarioMeta(
  scenario: ScenarioSummary,
  entry: ScenarioProgress | undefined,
  maxTotalScore: number,
  t: PropsLocale<typeof NS>['t'],
): string {
  const parts = [t('detail.likelihood', { value: scenario.likelihood })]
  if (entry !== undefined && entry.attemptCount > 0) {
    parts.push(entry.attemptCount === 1
      ? t('tree.attempts.one')
      : t('tree.attempts', { count: entry.attemptCount }))
  }
  if (entry?.latestWaitMs !== undefined) parts.push(t('tree.latestWait', { value: formatWait(entry.latestWaitMs) }))
  if (entry?.latestScore !== undefined) {
    parts.push(t('tree.latestScore', { value: `${entry.latestScore}/${maxTotalScore}` }))
  }
  return parts.join(' · ')
}

interface AttemptRowProps {
  attempt: DrillAttempt
  /** Row heading: the attempt stamp, or the archived snapshot title. */
  title: string
  /** Extra line shown under a snapshot title so archived rows keep their stamp. */
  stamp?: string
  maxTotalScore: number
  onOpen?: (attemptId: string) => void
  onDelete?: () => void
  t: PropsLocale<typeof NS>['t']
}

function AttemptRow({ attempt, title, stamp, maxTotalScore, onOpen, onDelete, t }: AttemptRowProps): ReactNode {
  const score = attemptScore(attempt)
  const summary = (
    <>
      <span className={styles.attemptTime}>{title}</span>
      {stamp === undefined ? null : <span className={styles.attemptMeta}>{stamp}</span>}
      <span className={styles.attemptMeta}>
        {formatWait(attempt.waitTimeMs)} · {formatSpeaking(attempt.speakingTimeMs)}
      </span>
      <span className={styles.attemptBadge} data-status={attempt.status}>
        {t(`tree.status.${attempt.status}` as ViewKey)}
      </span>
      {score === undefined ? null : <span className={styles.attemptScore}>{score}/{maxTotalScore}</span>}
    </>
  )
  return (
    <li className={styles.attemptRow} data-testid="gd-attempt-row" data-attempt-id={attempt.id}>
      {onOpen === undefined
        // Nothing owns replay yet, so the row reports history instead of
        // offering a click that would go nowhere.
        ? <div className={styles.attemptSummary}>{summary}</div>
        : (
          <button type="button" className={styles.attemptButton} onClick={() => { onOpen(attempt.id) }}>
            {summary}
          </button>
        )}
      {onDelete === undefined
        ? null
        : (
          <button type="button" className={styles.deleteButton} aria-label={t('tree.delete')} onClick={onDelete}>
            ×
          </button>
        )}
    </li>
  )
}
