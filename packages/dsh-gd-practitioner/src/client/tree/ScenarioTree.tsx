/**
 * The left Scenario Tree: the readiness overview, the four sort orders, the
 * practiced-card filter, the stage-grouped Level 1 rows with their pie-chart
 * icons, the Level 2 Drill Attempt rows that open a stored attempt's playback
 * and keep their guarded deletion, and the archived scenarios whose YAML left
 * the deck.
 *
 * Every number here is derived in memory from the attempt records the view
 * feeds in; nothing is stored twice.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'

import type {
  DeckCatalog,
  DeckLoadWarning,
  DeckSummary,
  DrillAttemptSummary,
} from '../../shared/contract.js'
import type { DrillTranslate } from '../remote-port.js'
import { ConfirmDialog } from './ConfirmDialog.js'
import {
  averageWaitBand,
  newestScore,
  scoreText,
  secondsText,
  SORT_MODES,
  type ArchivedScenario,
  type SortMode,
  type TreeDerivation,
  type TreeScenario,
} from './model.js'
import { ScorePie } from './ScorePie.js'
import styles from './ScenarioTree.module.css'

/** Props of the tree. */
export interface ScenarioTreeProps {
  t: DrillTranslate
  catalog: DeckCatalog | null
  deck: DeckSummary | null
  derivation: TreeDerivation
  listError: string | null
  activeScenarioId: string | null
  activeArchivedId: string | null
  /** The attempt whose frozen playback the pane is showing, if any. */
  activeAttemptId: string | null
  sort: SortMode
  hidePracticed: boolean
  onSortChange: (sort: SortMode) => void
  onHidePracticedChange: (hidden: boolean) => void
  onSelectScenario: (scenarioId: string) => void
  onSelectArchived: (scenarioId: string) => void
  /** Open one stored attempt's cold playback. */
  onSelectAttempt: (attemptId: string) => void
  /** Remove one attempt; the view owns the Remote call. */
  onDeleteAttempt: (attemptId: string) => void
}

/** Clock-minute stamp of one attempt, formatted for the reader's own locale. */
function stampOf(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString(undefined, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}


/** One Level 1 row and its optional Level 2 history; shared by live and archived scenarios. */
function ScenarioRow({
  t,
  testId,
  scenarioId,
  title,
  meta,
  score,
  attempts,
  maxTotalScore,
  scoreLabel,
  active,
  expanded,
  onSelect,
  onToggle,
  children,
}: {
  t: DrillTranslate
  testId: 'gd-scenario-row' | 'gd-archived-row'
  scenarioId: string
  title: string
  meta: string
  score: number | undefined
  attempts: number
  maxTotalScore: number | null
  scoreLabel: string
  active: boolean
  expanded: boolean
  onSelect: () => void
  onToggle: () => void
  children: ReactNode
}) {
  return (
    <li className={styles.scenario}>
      <div className={styles.rowWrap}>
        <button
          type="button"
          className={styles.scenarioRow}
          data-testid={testId}
          data-scenario-id={scenarioId}
          aria-current={active ? 'true' : undefined}
          onClick={onSelect}
        >
          <ScorePie score={score ?? null} maxTotalScore={maxTotalScore} label={scoreLabel} />
          <span className={styles.scenarioBody}>
            <span className={styles.scenarioTitle}>{title}</span>
            <span className={styles.scenarioMeta}>{meta}</span>
          </span>
        </button>
        {attempts === 0
          ? null
          : (
            <button
              type="button"
              className={styles.attemptToggle}
              aria-expanded={expanded}
              aria-label={t('tree.attempts.label')}
              onClick={onToggle}
            >
              <span aria-hidden="true">{expanded ? '▾' : '▸'}</span>
            </button>
          )}
      </div>
      {children}
    </li>
  )
}

/**
 * Render the scenario tree.
 * @param props - the deck, its derivation, the active rows, and the view's actions.
 */
export function ScenarioTree({
  t,
  catalog,
  deck,
  derivation,
  listError,
  activeScenarioId,
  activeArchivedId,
  activeAttemptId,
  sort,
  hidePracticed,
  onSortChange,
  onHidePracticedChange,
  onSelectScenario,
  onSelectArchived,
  onSelectAttempt,
  onDeleteAttempt,
}: ScenarioTreeProps) {
  const { groups, archived, overview } = derivation
  const warnings = catalog?.warnings ?? []
  const maxTotalScore = overview.maxTotalScore
  const [openIds, setOpenIds] = useState<ReadonlySet<string>>(() => new Set())
  const [archivedOpen, setArchivedOpen] = useState(false)
  const [archivedExpanded, setArchivedExpanded] = useState<ReadonlySet<string>>(() => new Set())
  const [pendingDelete, setPendingDelete] = useState<DrillAttemptSummary | null>(null)
  const previousActive = useRef<string | null>(null)
  const pinned = useRef(new Set<string>())

  // The drilled scenario expands automatically; the one it left collapses again
  // unless the reader pinned it open.
  useEffect(() => {
    const leaving = previousActive.current
    previousActive.current = activeScenarioId
    setOpenIds((previous) => {
      const next = new Set(previous)
      if (leaving !== null && !pinned.current.has(leaving)) next.delete(leaving)
      if (activeScenarioId !== null) next.add(activeScenarioId)
      return next
    })
  }, [activeScenarioId])

  useEffect(() => {
    if (activeArchivedId === null) return
    setArchivedOpen(true)
    setArchivedExpanded(previous => new Set(previous).add(activeArchivedId))
  }, [activeArchivedId])

  const toggleOpen = useCallback((scenarioId: string) => {
    const open = openIds.has(scenarioId)
    // Pin (or unpin) outside the updater, so a double-invoked updater cannot flip it twice.
    if (open) pinned.current.delete(scenarioId)
    else pinned.current.add(scenarioId)
    setOpenIds((previous) => {
      const next = new Set(previous)
      if (open) next.delete(scenarioId)
      else next.add(scenarioId)
      return next
    })
  }, [openIds])

  const toggleArchived = useCallback((scenarioId: string) => {
    setArchivedExpanded((previous) => {
      const next = new Set(previous)
      if (next.has(scenarioId)) next.delete(scenarioId)
      else next.add(scenarioId)
      return next
    })
  }, [])

  const scoreLabel = (score: number | undefined, attempts: number): string => {
    if (score !== undefined && maxTotalScore !== null) {
      return t('tree.scoreLabel', { score: scoreText(score), max: maxTotalScore })
    }
    return attempts === 0 ? t('tree.unpracticed') : t('tree.noScore')
  }

  const metaOf = (row: TreeScenario): string => {
    const parts = [t('tree.meta.likelihood', { value: row.ref.likelihood })]
    const latest = row.stat.latest
    if (latest === undefined) return parts.join(' · ')
    parts.push(t('tree.meta.attempts', { count: row.stat.attempts.length }))
    parts.push(t('tree.meta.wait', { seconds: secondsText(latest.waitTimeMs) }))
    if (row.stat.score !== undefined && maxTotalScore !== null) {
      parts.push(t('tree.meta.score', {
        score: scoreText(row.stat.score),
        max: maxTotalScore,
      }))
    }
    return parts.join(' · ')
  }

  const badgeOf = (attempt: DrillAttemptSummary): string => {
    if (attempt.status === 'completed' && attempt.totalScore !== undefined && maxTotalScore !== null) {
      return t('tree.meta.score', { score: scoreText(attempt.totalScore), max: maxTotalScore })
    }
    return t(`tree.status.${attempt.status}`)
  }

  const attemptList = (attempts: readonly DrillAttemptSummary[], label: string) => (
    <ul className={styles.attemptList} aria-label={label}>
      {attempts.map(attempt => (
        <li
          key={attempt.id}
          className={styles.attemptRow}
          data-testid="gd-attempt-row"
          data-attempt-id={attempt.id}
        >
          <button
            type="button"
            className={styles.attemptOpen}
            data-testid="gd-attempt-open"
            aria-current={attempt.id === activeAttemptId ? 'true' : undefined}
            onClick={() => { onSelectAttempt(attempt.id) }}
          >
            <span className={styles.attemptStamp}>{stampOf(attempt.createdAt)}</span>
            <span className={styles.attemptTiming}>
              {t('tree.attempt.timing', {
                wait: secondsText(attempt.waitTimeMs),
                speaking: secondsText(attempt.speakingTimeMs),
              })}
            </span>
            <span className={styles.attemptBadge} data-status={attempt.status}>
              {badgeOf(attempt)}
            </span>
          </button>
          <button
            type="button"
            className={styles.attemptDelete}
            aria-label={t('tree.attempt.delete')}
            onClick={() => { setPendingDelete(attempt) }}
          >
            ×
          </button>
        </li>
      ))}
    </ul>
  )

  const archivedRow = (group: ArchivedScenario) => {
    const expanded = archivedExpanded.has(group.scenarioId)
    const score = newestScore(group.attempts)
    return (
      <ScenarioRow
        key={group.scenarioId}
        t={t}
        testId="gd-archived-row"
        scenarioId={group.scenarioId}
        title={group.title}
        meta={t('tree.meta.attempts', { count: group.attempts.length })}
        score={score}
        attempts={group.attempts.length}
        maxTotalScore={maxTotalScore}
        scoreLabel={scoreLabel(score, group.attempts.length)}
        active={group.scenarioId === activeArchivedId}
        expanded={expanded}
        onSelect={() => { onSelectArchived(group.scenarioId) }}
        onToggle={() => { toggleArchived(group.scenarioId) }}
      >
        {expanded ? attemptList(group.attempts, t('tree.attempts.label')) : null}
      </ScenarioRow>
    )
  }

  return (
    <nav className={styles.tree} aria-label={t('tree.label')} data-testid="gd-tree">
      <section className={styles.overview} data-testid="gd-tree-overview">
        <span className={styles.metric} data-testid="gd-metric-practiced">
          {t('tree.overview.practiced', { practiced: overview.practiced, total: overview.total })}
        </span>
        <span
          className={styles.metric}
          data-testid="gd-metric-wait"
          data-band={overview.averageWaitMs === null ? 'none' : averageWaitBand(overview.averageWaitMs)}
        >
          {overview.averageWaitMs === null
            ? t('tree.noData')
            : t('tree.overview.wait', { seconds: secondsText(overview.averageWaitMs) })}
        </span>
        <span className={styles.metric} data-testid="gd-metric-score">
          {overview.recentAverageScore === null || maxTotalScore === null
            ? t('tree.noData')
            : t('tree.overview.recent', {
              score: scoreText(overview.recentAverageScore),
              max: maxTotalScore,
            })}
        </span>
      </section>

      <div className={styles.controls}>
        <div className={styles.sorts} role="group" aria-label={t('tree.sort.label')}>
          {SORT_MODES.map(mode => (
            <button
              key={mode}
              type="button"
              className={styles.sortButton}
              aria-pressed={sort === mode}
              onClick={() => { onSortChange(mode) }}
            >
              {t(`tree.sort.${mode}`)}
            </button>
          ))}
        </div>
        <button
          type="button"
          className={styles.hideToggle}
          role="switch"
          aria-checked={hidePracticed}
          onClick={() => { onHidePracticedChange(!hidePracticed) }}
        >
          {t('tree.hidePracticed')}
        </button>
      </div>

      {deck === null
        ? (
          <p className={styles.muted}>
            {listError === null ? t('state.loading') : t('state.listFailed', { message: listError })}
          </p>
        )
        : groups.map(group => (
          <section key={group.stage.id} className={styles.stage}>
            <h3 className={styles.stageTitle}>{group.stage.label}</h3>
            <ul className={styles.scenarioList}>
              {group.rows.map((row) => {
                const expanded = openIds.has(row.ref.id)
                return (
                  <ScenarioRow
                    key={row.ref.id}
                    t={t}
                    testId="gd-scenario-row"
                    scenarioId={row.ref.id}
                    title={row.ref.title}
                    meta={metaOf(row)}
                    score={row.stat.score}
                    attempts={row.stat.attempts.length}
                    maxTotalScore={maxTotalScore}
                    scoreLabel={scoreLabel(row.stat.score, row.stat.attempts.length)}
                    active={row.ref.id === activeScenarioId}
                    expanded={expanded}
                    onSelect={() => { onSelectScenario(row.ref.id) }}
                    onToggle={() => { toggleOpen(row.ref.id) }}
                  >
                    {expanded ? attemptList(row.stat.attempts, t('tree.attempts.label')) : null}
                  </ScenarioRow>
                )
              })}
            </ul>
          </section>
        ))}

      {deck !== null && deck.scenarios.length === 0
        ? <p className={styles.muted}>{t('tree.empty')}</p>
        : null}
      {deck !== null && deck.scenarios.length > 0 && groups.length === 0
        ? <p className={styles.muted}>{t('tree.emptyFiltered')}</p>
        : null}

      {catalog !== null && catalog.decks.length === 0 && listError === null
        ? <p className={styles.muted}>{t('state.noDecks', { root: catalog.decksRoot })}</p>
        : null}

      {archived.length === 0
        ? null
        : (
          <section className={styles.archived} aria-label={t('tree.archived')} data-testid="gd-archived">
            <button
              type="button"
              className={styles.archivedToggle}
              aria-expanded={archivedOpen}
              onClick={() => { setArchivedOpen(open => !open) }}
            >
              {t('tree.archived')}
            </button>
            {archivedOpen
              ? <ul className={styles.scenarioList}>{archived.map(archivedRow)}</ul>
              : null}
          </section>
        )}

      {warnings.length === 0
        ? null
        : (
          <section
            className={styles.warnings}
            aria-label={t('warnings.count', { count: warnings.length })}
          >
            <ul className={styles.warningList}>
              {warnings.map((warning: DeckLoadWarning) => (
                <li key={`${warning.file}-${warning.code}`} className={styles.warning}>
                  <span className={styles.warningFile}>{warning.file}</span>
                  <span className={styles.muted}>{warning.message}</span>
                </li>
              ))}
            </ul>
          </section>
        )}

      {pendingDelete === null
        ? null
        : (
          <ConfirmDialog
            title={t('confirm.delete.title')}
            body={t('confirm.delete.body')}
            confirmLabel={t('confirm.delete.confirm')}
            cancelLabel={t('confirm.cancel')}
            onCancel={() => { setPendingDelete(null) }}
            onConfirm={() => {
              const attemptId = pendingDelete.id
              setPendingDelete(null)
              onDeleteAttempt(attemptId)
            }}
          />
        )}
    </nav>
  )
}
