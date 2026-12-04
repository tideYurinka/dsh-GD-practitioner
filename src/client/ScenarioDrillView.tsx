/**
 * The Scenario Drill view: a fixed-height workspace above the host composer
 * with a drill-mode bar, a stage-grouped scenario list, and the selected
 * Scenario Card's keyboard drill loop.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  DeckList,
  DeckLoadWarning,
  DeckOverview,
  ScenarioDetail,
  ScenarioSummary,
  StageView,
} from '../deck/view'
import { ATTEMPT_FAILURE_REASONS } from '../attempt/model'
import type { GdPracticeApi } from './api'
import { useAttemptReview } from './attempt-review'
import {
  overviewMetrics,
  progressByScenario,
  sortScenarios,
  visibleScenarios,
  type AttemptSortMode,
  type ScenarioProgress,
} from './attempt-stats'
import { useAttemptStore } from './attempt-store'
import type { AudioCapturePort } from './audio'
import type { DrillSubmission } from './drill'
import { DrillPlayback } from './DrillPlayback'
import { DrillWorkspace } from './DrillWorkspace'
import { NS } from './locale'
import { messageOf } from './message'
import {
  REVEAL_WPM_OPTIONS,
  readRevealWpm,
  readStoredRevealWpm,
  toRevealWpm,
  writeRevealWpm,
  type RevealWpm,
} from './preferences'
import { ScenarioTree, type StageGroup } from './ScenarioTree'
import type { SpeechPort } from './speech'
import { useVoiceInput, VoiceStatusBar } from './voice'
import styles from './ScenarioDrillView.module.css'

export type ScenarioDrillViewProps = PropsLocale<typeof NS> & {
  api: GdPracticeApi
  /** DSH's official speech Remote port; absent renders pure-keyboard mode. */
  speech?: SpeechPort
  /** Browser microphone seam; absent renders pure-keyboard mode. */
  audio?: AudioCapturePort
  /** Outer Session that owns the submission provenance. */
  sessionId: string
  /** Consumer for a finished drill response; the view itself never persists attempts. */
  onSubmitAttempt?: (submission: DrillSubmission) => void
  /** Historical attempt the right pane should cold-read; the scenario tree drives it. */
  openAttemptId?: string
  /** Called when the pane opens or closes playback, so the tree can stay in sync. */
  onOpenAttempt?: (attemptId: string | undefined) => void
}

export function ScenarioDrillView({
  api,
  speech,
  audio,
  sessionId,
  t,
  onSubmitAttempt,
  openAttemptId,
  onOpenAttempt,
}: ScenarioDrillViewProps): ReactNode {
  const [playbackAttemptId, setPlaybackAttemptId] = useState<string | undefined>(openAttemptId)
  const [deckList, setDeckList] = useState<DeckList | undefined>()
  const [selectedDeckId, setSelectedDeckId] = useState<string | undefined>()
  const [overview, setOverview] = useState<DeckOverview | undefined>()
  const [overviewRevision, setOverviewVersion] = useState(0)
  const [selectedScenarioId, setSelectedScenarioId] = useState<string | undefined>()
  const [detail, setDetail] = useState<ScenarioDetail | undefined>()
  const [listError, setListError] = useState<string | undefined>()
  const [overviewError, setOverviewError] = useState<string | undefined>()
  const [detailError, setDetailError] = useState<string | undefined>()
  const [loadingList, setLoadingList] = useState(true)
  const [loadingOverview, setLoadingOverview] = useState(false)
  const [loadingDetail, setLoadingDetail] = useState(false)
  const [reloading, setReloading] = useState(false)
  const [warningsOpen, setWarningsOpen] = useState(false)
  const [wpm, setWpm] = useState<RevealWpm>(() => readRevealWpm())
  const [preferredProviderId, setPreferredProviderId] = useState<string | undefined>()
  const [sortMode, setSortMode] = useState<AttemptSortMode>('likelihood')
  const [hidePracticed, setHidePracticed] = useState(false)
  const voice = useVoiceInput({ speech, audio, preferredProviderId, t })
  const store = useAttemptStore(api, selectedDeckId)

  // The plugin row owns the provider preference and the pace this browser has
  // never chosen; a value already stored on this device outranks the default.
  useEffect(() => {
    let live = true
    api.getPreferences()
      .then((preferences) => {
        if (!live) return
        setPreferredProviderId(preferences.speechProviderId)
        if (readStoredRevealWpm() === undefined) setWpm(preferences.defaultWpm)
      })
      .catch(() => undefined)
    return () => { live = false }
  }, [api])

  // Playback is controllable from outside (the scenario tree) and closable from
  // inside; either side may drive it without fighting over the same state.
  useEffect(() => { setPlaybackAttemptId(openAttemptId) }, [openAttemptId])
  const openPlayback = useCallback((attemptId: string | undefined): void => {
    setPlaybackAttemptId(attemptId)
    onOpenAttempt?.(attemptId)
  }, [onOpenAttempt])
  const deleteAttempt = useCallback(async (attemptId: string): Promise<void> => {
    await store.remove(attemptId)
    // Replaying a record that no longer exists would only show stale history.
    if (playbackAttemptId === attemptId) openPlayback(undefined)
  }, [store.remove, playbackAttemptId, openPlayback])

  // Attempt state lives above the drill workspace: switching cards unmounts
  // the workspace but must not interrupt an in-flight Coach evaluation.
  const attemptReview = useAttemptReview(api, sessionId)
  const submitAttempt = useCallback((submission: DrillSubmission): void => {
    onSubmitAttempt?.(submission)
    attemptReview.submit(submission)
  }, [attemptReview.submit, onSubmitAttempt])

  useEffect(() => {
    let live = true
    setLoadingList(true)
    setListError(undefined)
    api.listDecks()
      .then((list) => {
        if (!live) return
        setDeckList(list)
        setSelectedDeckId(current => current !== undefined && list.decks.some(deck => deck.id === current)
          ? current
          : list.decks[0]?.id)
      })
      .catch((error: unknown) => {
        if (live) setListError(messageOf(error))
      })
      .finally(() => {
        if (live) setLoadingList(false)
      })
    return () => { live = false }
  }, [api])

  useEffect(() => {
    if (selectedDeckId === undefined) {
      // The tab that reloaded the decks root may have removed the deck we were
      // reading; leaving a stale overview would keep its tree on screen.
      setOverview(undefined)
      setLoadingOverview(false)
      return
    }
    let live = true
    setLoadingOverview(true)
    setOverviewError(undefined)
    api.getDeckOverview(selectedDeckId)
      .then((next) => {
        if (!live) return
        setOverview(next)
        setSelectedScenarioId(current => current !== undefined && next.scenarios.some(scenario => scenario.id === current)
          ? current
          : next.scenarios[0]?.id)
      })
      .catch((error: unknown) => {
        if (!live) return
        setOverview(undefined)
        setOverviewError(messageOf(error))
      })
      .finally(() => {
        if (live) setLoadingOverview(false)
      })
    return () => { live = false }
  }, [api, selectedDeckId, overviewRevision])

  const activeScenarioId = overview?.scenarios.some(scenario => scenario.id === selectedScenarioId) === true
    ? selectedScenarioId
    : undefined

  useEffect(() => {
    if (selectedDeckId === undefined || activeScenarioId === undefined) {
      setDetail(undefined)
      setDetailError(undefined)
      setLoadingDetail(false)
      return
    }
    let live = true
    setLoadingDetail(true)
    setDetailError(undefined)
    api.getScenarioDetail(selectedDeckId, activeScenarioId)
      .then((next) => {
        if (live) setDetail(next)
      })
      .catch((error: unknown) => {
        if (!live) return
        setDetail(undefined)
        setDetailError(messageOf(error))
      })
      .finally(() => {
        if (live) setLoadingDetail(false)
      })
    return () => { live = false }
  }, [api, selectedDeckId, activeScenarioId])

  const cardLanguage = overview?.deck.cardLanguage
    ?? deckList?.decks.find(deck => deck.id === selectedDeckId)?.cardLanguage
    ?? 'en'

  const warnings: DeckLoadWarning[] = useMemo(
    () => [...deckList?.warnings ?? [], ...overview?.warnings ?? []],
    [deckList, overview],
  )

  const scenarios = useMemo(() => overview?.scenarios ?? [], [overview])
  const progress = useMemo(
    () => progressByScenario(store.attempts, scenarios.map(scenario => scenario.id)),
    [store.attempts, scenarios],
  )
  const metrics = useMemo(
    () => overviewMetrics(scenarios, progress, store.attempts),
    [scenarios, progress, store.attempts],
  )
  const maxTotalScore = overview?.deck.maxTotalScore ?? 1

  const selectDeck = (deckId: string): void => {
    setSelectedDeckId(deckId)
    setOverview(undefined)
    setOverviewError(undefined)
    setSelectedScenarioId(undefined)
    setDetail(undefined)
    setDetailError(undefined)
    setLoadingDetail(false)
  }

  const selectScenario = (scenarioId: string): void => {
    setSelectedScenarioId(scenarioId)
    setDetail(undefined)
  }

  // The tree renders exactly this order, so arrow keys and visible rows cannot
  // disagree about which card is next.
  const groups = useMemo<StageGroup[]>(
    () => overview === undefined
      ? []
      : stagedScenarios(overview, sortMode, progress, hidePracticed, activeScenarioId),
    [overview, sortMode, progress, hidePracticed, activeScenarioId],
  )

  const scenarioIds = useMemo(() => groups.flatMap(group => group.scenarios.map(scenario => scenario.id)), [groups])
  const activeIndex = activeScenarioId === undefined ? -1 : scenarioIds.indexOf(activeScenarioId)
  const activeAttempt = selectedDeckId === undefined || detail === undefined
    ? undefined
    : attemptReview.viewFor(selectedDeckId, detail.scenario.id)

  const selectNeighbor = (direction: -1 | 1): void => {
    if (playbackAttemptId !== undefined) {
      setPlaybackAttemptId(undefined)
      onOpenAttempt?.(undefined)
    }
    if (activeIndex < 0) return
    const target = scenarioIds[activeIndex + direction]
    if (target !== undefined) selectScenario(target)
  }

  // Another tab reloaded the decks root: re-read the list and the overview, and
  // drop the selection if that tab also removed the deck we were reading.
  useEffect(() => {
    if (store.decksRevision === 0) return
    let live = true
    api.listDecks()
      .then((list) => {
        if (!live) return
        setDeckList(list)
        setSelectedDeckId(current => list.decks.some(deck => deck.id === current)
          ? current
          : list.decks[0]?.id)
      })
      .catch((error: unknown) => { if (live) setListError(messageOf(error)) })
    setOverviewVersion(revision => revision + 1)
    return () => { live = false }
  }, [api, store.decksRevision])

  /** Leave history and restart the same scenario as a brand-new drill cycle. */
  const reDrill = (deckId: string, scenarioId: string): void => {
    attemptReview.discard(deckId, scenarioId)
    setSelectedDeckId(deckId)
    setSelectedScenarioId(scenarioId)
    setPlaybackAttemptId(undefined)
    onOpenAttempt?.(undefined)
  }

  const changeWpm = (value: string): void => {
    const next = toRevealWpm(value)
    setWpm(next)
    writeRevealWpm(next)
  }

  const reload = async (): Promise<void> => {
    setReloading(true)
    setListError(undefined)
    try {
      const list = await api.reloadDecks()
      setDeckList(list)
      const nextDeckId = selectedDeckId !== undefined && list.decks.some(deck => deck.id === selectedDeckId)
        ? selectedDeckId
        : list.decks[0]?.id
      setOverview(undefined)
      setOverviewError(undefined)
      setSelectedScenarioId(undefined)
      setDetail(undefined)
      setDetailError(undefined)
      setLoadingDetail(false)
      setSelectedDeckId(nextDeckId)
      setOverviewVersion(version => version + 1)
    } catch (error: unknown) {
      setListError(messageOf(error))
    } finally {
      setReloading(false)
    }
  }

  return (
    <section className={styles.root} data-testid="gd-scenario-drill">
      <header className={styles.controlBar}>
        <div className={styles.modes} role="group" aria-label={t('mode.group')}>
          <button type="button" className={styles.modeActive} aria-pressed="true">
            {t('mode.drill')}
          </button>
          <button type="button" className={styles.modeButton} disabled title={t('mode.mockHint')}>
            {t('mode.mock')}
          </button>
        </div>
        <div className={styles.deckControls}>
          <label className={styles.deckLabel} htmlFor="gd-scenario-deck">{t('deck.label')}</label>
          <select
            id="gd-scenario-deck"
            className={styles.deckSelect}
            value={selectedDeckId ?? ''}
            disabled={deckList === undefined || deckList.decks.length === 0}
            onChange={(event) => { selectDeck(event.target.value) }}
          >
            {deckList?.decks.length === 0
              ? <option value="">{t('empty.title')}</option>
              : null}
            {deckList?.decks.map(deck => <option key={deck.id} value={deck.id}>{deck.title}</option>)}
          </select>
          {warnings.length > 0
            ? (
              <button
                type="button"
                className={styles.warningToggle}
                aria-expanded={warningsOpen}
                onClick={() => { setWarningsOpen(open => !open) }}
              >
                {warningsOpen ? t('warnings.hide') : t('warnings.show', { count: warnings.length })}
              </button>
            )
            : null}
          <label className={styles.deckLabel} htmlFor="gd-reveal-wpm">{t('wpm.label')}</label>
          <select
            id="gd-reveal-wpm"
            className={styles.deckSelect}
            value={wpm}
            onChange={(event) => { changeWpm(event.target.value) }}
          >
            {REVEAL_WPM_OPTIONS.map(option => (
              <option key={option} value={option}>{t('wpm.option', { value: option })}</option>
            ))}
          </select>
          <button
            type="button"
            className={styles.reloadButton}
            disabled={reloading}
            onClick={() => { void reload() }}
          >
            {reloading ? t('deck.reloading') : t('deck.reload')}
          </button>
        </div>
      </header>

      <VoiceStatusBar controller={voice} t={t} />

      {warningsOpen && warnings.length > 0
        ? (
          <ul className={styles.warningList} aria-label={t('warnings.title')}>
            {warnings.map((warning, index) => (
              <li key={`${warning.file}:${index}`} className={styles.warningItem}>
                <span className={styles.warningFile}>{warning.file}</span>
                <span>{warning.message}</span>
              </li>
            ))}
          </ul>
        )
        : null}

      <div className={styles.body}>
        <nav className={styles.listPane} aria-label={t('list.label')}>
          {loadingList && deckList === undefined
            ? <p className={styles.status} role="status">{t('loading')}</p>
            : null}
          {listError !== undefined
            ? (
              <div className={styles.errorBox} role="alert">
                <p className={styles.errorTitle}>{t('error.title')}</p>
                <p className={styles.errorMessage}>{listError}</p>
                <button type="button" className={styles.retryButton} onClick={() => { void reload() }}>
                  {t('error.retry')}
                </button>
              </div>
            )
            : null}
          {deckList !== undefined && deckList.decks.length === 0 && listError === undefined
            ? (
              <div className={styles.emptyBox}>
                <p className={styles.emptyTitle}>{t('empty.title')}</p>
                <p className={styles.emptyHint}>{t('empty.hint')}</p>
              </div>
            )
            : null}
          {overview === undefined
            ? null
            : (
              <ScenarioTree
                groups={groups}
                attempts={store.attempts}
                progress={progress}
                metrics={metrics}
                maxTotalScore={maxTotalScore}
                activeScenarioId={activeScenarioId}
                sortMode={sortMode}
                hidePracticed={hidePracticed}
                onSortChange={setSortMode}
                onHidePracticedChange={setHidePracticed}
                onSelectScenario={selectScenario}
                onOpenAttempt={openPlayback}
                onDeleteAttempt={deleteAttempt}
                t={t}
              />
            )}
          {store.error === undefined
            ? null
            : <p className={styles.errorBox} role="alert">{store.error}</p>}
        </nav>

        <div className={styles.detailPane}>
          {loadingOverview && overview === undefined
            ? <p className={styles.status} role="status">{t('loading.overview')}</p>
            : null}
          {overviewError !== undefined
            ? <p className={styles.errorBox} role="alert">{overviewError}</p>
            : null}
          {overview !== undefined && activeScenarioId === undefined && detailError === undefined
            ? <p className={styles.status}>{t('detail.empty')}</p>
            : null}
          {loadingDetail && detail === undefined
            ? <p className={styles.status} role="status">{t('loading.detail')}</p>
            : null}
          {detailError !== undefined
            ? <p className={styles.errorBox} role="alert">{detailError}</p>
            : null}
          {playbackAttemptId !== undefined
            ? (
              <DrillPlayback
                key={playbackAttemptId}
                api={api}
                attemptId={playbackAttemptId}
                voice={voice.active}
                onClose={() => { openPlayback(undefined) }}
                onNavigate={selectNeighbor}
                onReDrill={reDrill}
                t={t}
              />
            )
            : null}
          {playbackAttemptId === undefined && detail !== undefined && selectedDeckId !== undefined
            ? (
              <DrillWorkspace
                key={`${selectedDeckId}:${detail.scenario.id}`}
                api={api}
                deckId={selectedDeckId}
                detail={detail}
                cardLanguage={cardLanguage}
                wpm={wpm}
                canPrevious={activeIndex > 0}
                canNext={activeIndex >= 0 && activeIndex < scenarioIds.length - 1}
                voice={voice.active}
                attempt={activeAttempt}
                onSubmitAttempt={submitAttempt}
                onRetry={activeAttempt === undefined || activeAttempt.failure === ATTEMPT_FAILURE_REASONS.deleted
                  ? undefined
                  : () => { attemptReview.retry(activeAttempt) }}
                onNavigate={selectNeighbor}
                onVoiceFailure={voice.degrade}
                t={t}
              />
            )
            : null}
        </div>
      </div>
    </section>
  )
}

/**
 * Bucket the deck's cards by stage, order each stage, then drop what the
 * practiced filter hides. Stages declared by the deck keep their order; a stage
 * only a card mentions is appended so no card can go missing.
 */
function stagedScenarios(
  overview: DeckOverview,
  sortMode: AttemptSortMode,
  progress: ReadonlyMap<string, ScenarioProgress>,
  hidePracticed: boolean,
  activeScenarioId: string | undefined,
): StageGroup[] {
  const byStage = new Map<string, ScenarioSummary[]>()
  for (const scenario of overview.scenarios) {
    const bucket = byStage.get(scenario.stage)
    if (bucket === undefined) byStage.set(scenario.stage, [scenario])
    else bucket.push(scenario)
  }
  const stages: StageView[] = [...overview.stages]
  for (const stageId of byStage.keys()) {
    if (!stages.some(stage => stage.id === stageId)) stages.push({ id: stageId, label: stageId })
  }
  return stages
    .map(stage => ({
      stage,
      scenarios: visibleScenarios(
        sortScenarios(byStage.get(stage.id) ?? [], sortMode, progress),
        progress,
        hidePracticed,
        activeScenarioId,
      ),
    }))
    .filter(group => group.scenarios.length > 0)
}
