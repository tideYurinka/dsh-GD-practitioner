/**
 * Scenario Drill workspace: a mode switcher, deck switcher, reload control, and
 * a stage-grouped scenario tree beside one scenario's drill workspace. Layout
 * fills the conversation view it is registered into, so the host composer stays
 * below it and only the panes scroll.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'

import type { DeckCatalog, DeckSummary, ScenarioDetail } from '../shared/contract.js'
import type { DrillSubmission, DrillWpm } from './drill/machine.js'
import { toDrillWpm } from './drill/machine.js'
import { DrillWorkspace } from './drill/DrillWorkspace.js'
import styles from './ScenarioDrillView.module.css'
import type { DrillTranslate, GdPracticePort } from './remote-port.js'

/** LocalStorage key holding the reader's chosen reveal pace. */
const WPM_STORAGE_KEY = 'gd-practitioner.wpm'

/** Props of the view; the slot registration and tests supply them. */
export interface ScenarioDrillViewProps {
  t: DrillTranslate
  /** Deck operations; absent when the Host namespace is not mounted in this window. */
  port: GdPracticePort | undefined
  /** Receives one finished keyboard turn; the Host persistence port is wired later. */
  onSubmit?: (submission: DrillSubmission) => void
}

interface DetailState {
  scenarioId: string | null
  detail: ScenarioDetail | null
  error: string | null
}

/** Reading pace persisted in this browser; a blocked or empty store falls back. */
function readStoredWpm(): DrillWpm {
  try {
    return toDrillWpm(window.localStorage.getItem(WPM_STORAGE_KEY))
  } catch {
    return toDrillWpm(undefined)
  }
}

/**
 * Render the Scenario Drill workspace.
 * @param props - translate seat, the deck operations port, and the submission port.
 */
export function ScenarioDrillView({ t, port, onSubmit }: ScenarioDrillViewProps) {
  const [catalog, setCatalog] = useState<DeckCatalog | null>(null)
  const [listError, setListError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [deckId, setDeckId] = useState<string | null>(null)
  const [scenarioId, setScenarioId] = useState<string | null>(null)
  const [pane, setPane] = useState<DetailState>({ scenarioId: null, detail: null, error: null })
  const [wpm, setWpm] = useState<DrillWpm>(readStoredWpm)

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

  /** The tree's stage groups; navigation follows their concatenation. */
  const stageGroups = useMemo(() => {
    if (activeDeck === null) return []
    return activeDeck.stages
      .map(stage => ({
        stage,
        scenarios: activeDeck.scenarios.filter(scenario => scenario.stage === stage.id),
      }))
      .filter(group => group.scenarios.length > 0)
  }, [activeDeck])

  const orderedScenarios = useMemo(() => stageGroups.flatMap(group => group.scenarios), [stageGroups])

  const changeWpm = useCallback((next: DrillWpm) => {
    setWpm(next)
    try {
      window.localStorage.setItem(WPM_STORAGE_KEY, String(next))
    } catch {
      // A blocked storage area only costs the persisted preference, never the drill.
    }
  }, [])

  const navigate = useCallback((direction: -1 | 1) => {
    setScenarioId(current => {
      if (current === null) return current
      const index = orderedScenarios.findIndex(scenario => scenario.id === current)
      return orderedScenarios[index + direction]?.id ?? current
    })
  }, [orderedScenarios])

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
            : stageGroups.map(({ stage, scenarios }) => (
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
            ))}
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
                  : (
                    <DrillWorkspace
                      key={pane.detail.id}
                      detail={pane.detail}
                      stageLabel={stageOf(pane.detail.stage)}
                      wpm={wpm}
                      t={t}
                      onWpmChange={changeWpm}
                      onSubmit={onSubmit}
                      onNavigate={navigate}
                    />
                  )}
        </div>
      </div>
    </section>
  )
}
