/**
 * Scenario Drill workspace: a mode switcher, deck switcher, reload control, and
 * a stage-grouped scenario tree beside one scenario's reading pane. Layout fills
 * the conversation view it is registered into, so the host composer stays below
 * it and only the panes scroll.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'

import type { DeckCatalog, DeckSummary, ScenarioDetail } from '../shared/contract.js'
import styles from './ScenarioDrillView.module.css'
import type { DrillTranslate, GdPracticePort } from './remote-port.js'

/** Props of the view; the slot registration and tests supply both. */
export interface ScenarioDrillViewProps {
  t: DrillTranslate
  /** Deck operations; absent when the Host namespace is not mounted in this window. */
  port: GdPracticePort | undefined
}

interface DetailState {
  scenarioId: string | null
  detail: ScenarioDetail | null
  error: string | null
}

/** One scenario's reading pane: background, turns, and its Speaking Cards. */
function ScenarioPane({ detail, stageLabel, t }: {
  detail: ScenarioDetail
  stageLabel: string | undefined
  t: DrillTranslate
}) {
  return (
    <article className={styles.detail} data-testid="gd-detail">
      <header className={styles.detailHeader}>
        <h2 className={styles.detailTitle}>{detail.title}</h2>
        <p className={styles.detailMeta}>
          {stageLabel === undefined ? null : <span>{t('detail.stage')}: {stageLabel}</span>}
        </p>
      </header>

      <section className={styles.section}>
        <h3 className={styles.sectionTitle}>{t('detail.background')}</h3>
        <p className={styles.paragraph}>{detail.background}</p>
      </section>

      <section className={styles.section}>
        <h3 className={styles.sectionTitle}>{t('detail.priorTurns')}</h3>
        {detail.priorTurns.length === 0
          ? <p className={styles.muted}>{t('detail.noPriorTurns')}</p>
          : (
            <ul className={styles.turns}>
              {detail.priorTurns.map((turn, index) => (
                <li key={`${turn.speaker}-${String(index)}`} className={styles.turn}>
                  <span className={styles.speaker}>{turn.speaker}</span>
                  <span className={styles.turnText}>{turn.text}</span>
                </li>
              ))}
            </ul>
          )}
      </section>

      <section className={styles.section}>
        <h3 className={styles.sectionTitle}>{t('detail.latestTurn')}</h3>
        <div className={styles.latestTurn}>
          <span className={styles.speaker}>{detail.latestTurn.speaker}</span>
          <p className={styles.turnText}>{detail.latestTurn.text}</p>
        </div>
      </section>

      <section className={styles.section}>
        <h3 className={styles.sectionTitle}>{t('detail.speakingCards')}</h3>
        <ul className={styles.cards}>
          {detail.speakingCards.map(card => (
            <li key={card.id} className={styles.card} data-testid="gd-speaking-card">
              <header className={styles.cardHeader}>
                <span className={styles.moveType}>{card.moveType}</span>
                <ul className={styles.tags}>
                  {card.sourceRefs.map(ref => (
                    <li key={ref.id} className={styles.tag} title={ref.label}>{`[${ref.tag}]`}</li>
                  ))}
                </ul>
                {card.includedInA4
                  ? <span className={styles.a4Badge} data-testid="gd-a4-badge">{t('detail.a4')}</span>
                  : null}
              </header>
              <p className={styles.whenToUse}>{card.whenToUse}</p>
              <h4 className={styles.cardSubtitle}>{t('detail.outline')}</h4>
              <ul className={styles.outline}>
                {card.examOutline.map((line, index) => (
                  <li key={`${card.id}-${String(index)}`}>{line}</li>
                ))}
              </ul>
              <h4 className={styles.cardSubtitle}>{t('detail.practiceScript')}</h4>
              <p className={styles.paragraph}>{card.practiceScript.text}</p>
              <p className={styles.muted}>{t('detail.seconds', { seconds: card.practiceScript.estimatedSeconds })}</p>
            </li>
          ))}
        </ul>
      </section>
    </article>
  )
}

/**
 * Render the Scenario Drill workspace.
 * @param props - translate seat and the deck operations port.
 */
export function ScenarioDrillView({ t, port }: ScenarioDrillViewProps) {
  const [catalog, setCatalog] = useState<DeckCatalog | null>(null)
  const [listError, setListError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [deckId, setDeckId] = useState<string | null>(null)
  const [scenarioId, setScenarioId] = useState<string | null>(null)
  const [pane, setPane] = useState<DetailState>({ scenarioId: null, detail: null, error: null })

  const loadCatalog = useCallback(async (reload: boolean): Promise<void> => {
    if (port === undefined) return
    setBusy(true)
    setListError(null)
    const result = reload ? await port.reloadDecks() : await port.listDecks()
    setBusy(false)
    if (!result.ok) {
      setListError(result.error.message)
      return
    }
    setCatalog(result.value)
    setDeckId(current => result.value.decks.some(deck => deck.id === current)
      ? current
      : result.value.decks[0]?.id ?? null)
  }, [port])

  useEffect(() => { void loadCatalog(false) }, [loadCatalog])

  const activeDeck = useMemo<DeckSummary | null>(
    () => catalog?.decks.find(deck => deck.id === deckId) ?? null,
    [catalog, deckId],
  )

  useEffect(() => {
    setScenarioId(current => activeDeck?.scenarios.some(scenario => scenario.id === current)
      ? current
      : activeDeck?.scenarios[0]?.id ?? null)
  }, [activeDeck])

  const activeScenarioId = activeDeck === null ? null : scenarioId

  useEffect(() => {
    if (port === undefined || activeDeck === null || activeScenarioId === null) {
      setPane({ scenarioId: null, detail: null, error: null })
      return
    }
    let cancelled = false
    void (async () => {
      const result = await port.getScenarioDetail(activeDeck.id, activeScenarioId)
      if (cancelled) return
      setPane(result.ok
        ? { scenarioId: activeScenarioId, detail: result.value, error: null }
        : { scenarioId: activeScenarioId, detail: null, error: result.error.message })
    })()
    return () => { cancelled = true }
  }, [port, activeDeck, activeScenarioId])

  const warnings = catalog?.warnings ?? []
  const stageOf = (stageId: string): string | undefined =>
    activeDeck?.stages.find(stage => stage.id === stageId)?.label
  const pendingDetail = pane.scenarioId !== activeScenarioId

  return (
    <section className={styles.workspace} data-testid="gd-workspace">
      <header className={styles.topBar}>
        <div className={styles.modes} role="group" aria-label={t('mode.group')}>
          <button type="button" className={styles.modeActive} aria-pressed="true">
            {t('mode.scenarioDrill')}
          </button>
          <button
            type="button"
            className={styles.modeDisabled}
            aria-pressed="false"
            disabled
            title={t('mode.mockDiscussionHint')}
          >
            {t('mode.mockDiscussion')}
          </button>
        </div>

        <div className={styles.deckControls}>
          <select
            className={styles.deckSelect}
            value={activeDeck?.id ?? ''}
            aria-label={t('deck.label')}
            onChange={event => { setDeckId(event.target.value) }}
          >
            {(catalog?.decks ?? []).map(deck => (
              <option key={deck.id} value={deck.id}>{deck.title}</option>
            ))}
          </select>
          <button
            type="button"
            className={styles.reload}
            onClick={() => { void loadCatalog(true) }}
            disabled={busy || port === undefined}
          >
            {busy ? t('deck.reloading') : t('deck.reload')}
          </button>
          {warnings.length === 0 ? null : (
            <span className={styles.warningChip} role="status" data-testid="gd-warning-chip">
              {t('warnings.count', { count: warnings.length })}
            </span>
          )}
        </div>
      </header>

      <div className={styles.body}>
        <nav className={styles.tree} aria-label={t('tree.label')} data-testid="gd-tree">
          {activeDeck === null
            ? <p className={styles.muted}>{listError === null ? t('state.loading') : t('state.listFailed', { message: listError })}</p>
            : activeDeck.stages.map(stage => {
              const scenarios = activeDeck.scenarios.filter(scenario => scenario.stage === stage.id)
              if (scenarios.length === 0) return null
              return (
                <section key={stage.id} className={styles.stage}>
                  <h3 className={styles.stageTitle}>{stage.label}</h3>
                  <ul className={styles.scenarioList}>
                    {scenarios.map(scenario => (
                      <li key={scenario.id}>
                        <button
                          type="button"
                          className={styles.scenarioRow}
                          aria-current={scenario.id === activeScenarioId ? 'true' : undefined}
                          onClick={() => { setScenarioId(scenario.id) }}
                        >
                          <span className={styles.scenarioTitle}>{scenario.title}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              )
            })}

          {activeDeck !== null && activeDeck.scenarios.length === 0
            ? <p className={styles.muted}>{t('tree.empty')}</p>
            : null}

          {catalog !== null && catalog.decks.length === 0 && listError === null
            ? <p className={styles.muted}>{t('state.noDecks', { root: catalog.decksRoot })}</p>
            : null}

          {warnings.length === 0 ? null : (
            <section className={styles.warnings} aria-label={t('warnings.count', { count: warnings.length })}>
              <ul className={styles.warningList}>
                {warnings.map(warning => (
                  <li key={`${warning.file}-${warning.code}`} className={styles.warning}>
                    <span className={styles.warningFile}>{warning.file}</span>
                    <span className={styles.muted}>{warning.message}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </nav>

        <div className={styles.pane}>
          {port === undefined
            ? <p className={styles.muted}>{t('state.unavailable')}</p>
            : pane.error !== null
              ? <p className={styles.muted}>{t('state.detailFailed', { message: pane.error })}</p>
              : pendingDetail
                ? <p className={styles.muted}>{t('state.loadingScenario')}</p>
                : pane.detail === null
                  ? <p className={styles.muted}>{t('detail.empty')}</p>
                  : <ScenarioPane detail={pane.detail} stageLabel={stageOf(pane.detail.stage)} t={t} />}
        </div>
      </div>
    </section>
  )
}
