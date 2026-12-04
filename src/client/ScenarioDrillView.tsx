/**
 * The Scenario Drill reading view: a fixed-height workspace above the host
 * composer with a drill-mode bar, a stage-grouped scenario list, and the
 * selected Scenario Card's reading pane.
 */
import { useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import type { Translate } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  DeckList,
  DeckLoadWarning,
  DeckOverview,
  ScenarioDetail,
  ScenarioSummary,
  StageView,
} from '../deck/view'
import type { GdPracticeApi } from './api'
import type { ViewKey } from './locale'
import styles from './ScenarioDrillView.module.css'

export interface ScenarioDrillViewProps {
  api: GdPracticeApi
  t: Translate<ViewKey>
}

interface StageGroup {
  stage: StageView
  scenarios: ScenarioSummary[]
}

export function ScenarioDrillView({ api, t }: ScenarioDrillViewProps): ReactNode {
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

  const warnings: DeckLoadWarning[] = useMemo(
    () => [...deckList?.warnings ?? [], ...overview?.warnings ?? []],
    [deckList, overview],
  )
  const groups = useMemo(() => overview === undefined ? [] : groupScenarios(overview), [overview])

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
          {groups.map(group => (
            <section key={group.stage.id} className={styles.stageGroup}>
              <h3 className={styles.stageTitle}>{group.stage.label}</h3>
              <ul className={styles.scenarioList}>
                {group.scenarios.map(scenario => (
                  <li key={scenario.id}>
                    <button
                      type="button"
                      className={styles.scenarioButton}
                      aria-current={scenario.id === activeScenarioId ? 'true' : undefined}
                      onClick={() => { selectScenario(scenario.id) }}
                    >
                      <span className={styles.scenarioTitle}>{scenario.title}</span>
                      <span className={styles.scenarioMeta}>
                        {t('detail.likelihood', { value: scenario.likelihood })}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ))}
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
          {detail !== undefined ? <ScenarioReadingPane detail={detail} t={t} /> : null}
        </div>
      </div>
    </section>
  )
}

interface ScenarioReadingPaneProps {
  detail: ScenarioDetail
  t: Translate<ViewKey>
}

function ScenarioReadingPane({ detail, t }: ScenarioReadingPaneProps): ReactNode {
  return (
    <article className={styles.reading} aria-label={detail.scenario.title}>
      <header className={styles.readingHeader}>
        <h2 className={styles.readingTitle}>{detail.scenario.title}</h2>
        <p className={styles.readingMeta}>
          <span>{t('detail.stage')}: {detail.stageLabel}</span>
          <span>{t('detail.likelihood', { value: detail.scenario.likelihood })}</span>
        </p>
      </header>

      <section className={styles.section}>
        <h3 className={styles.sectionTitle}>{t('detail.background')}</h3>
        <p className={styles.paragraph}>{detail.background}</p>
      </section>

      {detail.priorTurns.length > 0
        ? (
          <section className={styles.section}>
            <h3 className={styles.sectionTitle}>{t('detail.priorTurns')}</h3>
            <ul className={styles.turnList}>
              {detail.priorTurns.map((turn, index) => (
                <li key={`${turn.speaker}:${index}`} className={styles.turn}>
                  <span className={styles.speaker}>{turn.speaker}</span>
                  <span className={styles.turnText}>{turn.text}</span>
                </li>
              ))}
            </ul>
          </section>
        )
        : null}

      <section className={styles.section}>
        <h3 className={styles.sectionTitle}>{t('detail.latestTurn')}</h3>
        <p className={styles.latestTurn}>
          <span className={styles.speaker}>{detail.latestTurn.speaker}</span>
          <span>{detail.latestTurn.text}</span>
        </p>
      </section>

      <section className={styles.section}>
        <h3 className={styles.sectionTitle}>{t('detail.speakingCards')}</h3>
        <ul className={styles.cardList}>
          {detail.speakingCards.map(card => (
            <li key={card.id} className={styles.card}>
              <div className={styles.cardHeader}>
                <code className={styles.moveType}>{card.moveType}</code>
                <span className={styles.tags}>
                  {card.sources.map(source => (
                    <span key={source.id} className={styles.tag} title={source.label}>{`[${source.tag}]`}</span>
                  ))}
                </span>
                {card.a4Included
                  ? <span className={styles.a4Badge} title={detail.a4Title}>{t('detail.a4')}</span>
                  : null}
              </div>
              <p className={styles.whenToUse}>{card.whenToUse}</p>
              <ul className={styles.outline}>
                {card.examOutline.map((bullet, index) => <li key={`${card.id}:${index}`}>{bullet}</li>)}
              </ul>
              <div className={styles.practiceScript}>
                <span className={styles.scriptLabel}>
                  {t('detail.practiceScript')}
                  {' · '}
                  {t('detail.seconds', { seconds: card.practiceScript.estimatedSeconds })}
                </span>
                <p className={styles.paragraph}>{card.practiceScript.text}</p>
              </div>
            </li>
          ))}
        </ul>
      </section>
    </article>
  )
}

function groupScenarios(overview: DeckOverview): StageGroup[] {
  const byStage = new Map<string, ScenarioSummary[]>()
  for (const scenario of overview.scenarios) {
    const bucket = byStage.get(scenario.stage)
    if (bucket === undefined) byStage.set(scenario.stage, [scenario])
    else bucket.push(scenario)
  }
  const stages: StageView[] = [...overview.stages]
  for (const stageId of byStage.keys()) {
    if (!stages.some(stage => stage.id === stageId)) {
      stages.push({ id: stageId, label: stageId })
    }
  }
  return stages
    .map(stage => ({ stage, scenarios: byStage.get(stage.id) ?? [] }))
    .filter(group => group.scenarios.length > 0)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
