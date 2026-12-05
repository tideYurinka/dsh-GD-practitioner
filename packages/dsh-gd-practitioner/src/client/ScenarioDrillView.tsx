/**
 * Scenario Drill workspace: a mode switcher, deck switcher, reload control, and
 * a stage-grouped scenario tree beside one scenario's drill workspace. Layout
 * fills the conversation view it is registered into, so the host composer stays
 * below it and only the panes scroll.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'

import type { DeckCatalog, DeckSummary, ScenarioDetail } from '../shared/contract.js'
import type { DrillSubmission, DrillWpm } from './drill/machine.js'
import { DRILL_CONSTANTS, toDrillWpm } from './drill/machine.js'
import { DrillWorkspace, type DrillVoiceConfig } from './drill/DrillWorkspace.js'
import { attemptReviewKey, useAttemptReviews } from './review/use-attempt-reviews.js'
import styles from './ScenarioDrillView.module.css'
import type { DrillTranslate, GdPracticePort } from './remote-port.js'
import type { SpeechCatalogLike, SpeechPort } from './speech/speech-port.js'
import type { VoiceAudioPort } from './voice/capture.js'
import { useVoiceRuntime } from './voice/useVoiceRuntime.js'
import { VoiceStatusBar } from './voice/VoiceStatusBar.js'

/** LocalStorage key holding the reader's chosen reveal pace. */
const WPM_STORAGE_KEY = 'gd-practitioner.wpm'
/** Longest formal recording; 120 s of 16 kHz mono PCM16 stays under the 4 MiB intake limit. */
const DRILL_MAX_SECONDS = DRILL_CONSTANTS.MAX_SPEAKING_MS / 1000
/** Bytes one second of 16 kHz mono PCM16 adds after the 44-byte WAV header. */
const WAV_BYTES_PER_SECOND = 16_000 * 2
/** WAV header the encoder writes before the sample data. */
const WAV_HEADER_BYTES = 44

/**
 * Length the formal recording may reach: the drill's own cap, the Host's
 * duration limit, and the Host's WAV byte limit, whichever is tightest.
 * @param catalog - readiness snapshot carrying the Host's intake limits.
 */
function allowedRecordingSeconds(catalog: SpeechCatalogLike | null): number {
  if (catalog === null) return DRILL_MAX_SECONDS
  const byBytes = Math.floor((catalog.maxAudioBytes - WAV_HEADER_BYTES) / WAV_BYTES_PER_SECOND)
  return Math.max(1, Math.min(catalog.maxDurationSeconds, DRILL_MAX_SECONDS, byBytes))
}

/** Props of the view; the slot registration and tests supply them. */
export interface ScenarioDrillViewProps {
  t: DrillTranslate
  /** Host operations; absent when the namespace is not mounted in this window. */
  port: GdPracticePort | undefined
  /** DSH's speech Remote; absent when the official voice bundle is not enabled. */
  speech?: SpeechPort
  /** Browser microphone boundary; tests inject a stub. */
  audio?: VoiceAudioPort
  /** Outer host Session the attempt is submitted from, recorded as provenance. */
  parentSessionId?: string | undefined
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
 * @param props - translate seat, the Host port, the voice ports, and the submitting Session id.
 */
export function ScenarioDrillView({ t, port, speech, audio, parentSessionId }: ScenarioDrillViewProps) {
  const [catalog, setCatalog] = useState<DeckCatalog | null>(null)
  const [listError, setListError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [deckId, setDeckId] = useState<string | null>(null)
  const [scenarioId, setScenarioId] = useState<string | null>(null)
  const [pane, setPane] = useState<DetailState>({ scenarioId: null, detail: null, error: null })
  const [wpm, setWpm] = useState<DrillWpm>(readStoredWpm)
  const [configuredProviderId, setConfiguredProviderId] = useState<string | null>(null)

  // The voice preflight belongs to the whole view, not to one scenario card.
  const voice = useVoiceRuntime({ speech, audio, configuredProviderId })

  useEffect(() => {
    if (port === undefined) return
    let cancelled = false
    void port.getVoicePreference().then((result) => {
      if (!cancelled && result.ok) setConfiguredProviderId(result.value.providerId)
    })
    return () => { cancelled = true }
  }, [port])

  const { byScenario: reviews, submit: submitReview, retry: retryReview } = useAttemptReviews(port)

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

  const submitAttempt = useCallback((deckId: string, submission: DrillSubmission) => {
    submitReview(deckId, submission, parentSessionId ?? '')
  }, [parentSessionId, submitReview])

  const retryAttempt = useCallback((reviewKey: string) => {
    retryReview(reviewKey)
  }, [retryReview])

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
  const shownDetail = pane.error === null && !pendingDetail ? pane.detail : null
  const reviewKey = activeDeck === null || shownDetail === null
    ? null
    : attemptReviewKey(activeDeck.id, shownDetail.id)

  // The drill speaks only while the preflight says voice is usable for this deck's language.
  const { status: voiceStatus, speech: speechPort, audio: audioPort, catalog: speechCatalog, reportCaptureFailure } = voice
  const cardLanguage = activeDeck?.cardLanguage ?? 'auto'
  const drillVoice = useMemo<DrillVoiceConfig | undefined>(() => {
    if (voiceStatus.mode !== 'voice' || speechPort === undefined || audioPort === undefined) return undefined
    if (voiceStatus.providerId === null) return undefined
    return {
      speech: speechPort,
      audio: audioPort,
      providerId: voiceStatus.providerId,
      language: cardLanguage,
      maxDurationSeconds: allowedRecordingSeconds(speechCatalog),
      onDegraded: reportCaptureFailure,
    }
  }, [audioPort, cardLanguage, reportCaptureFailure, speechCatalog, speechPort, voiceStatus.mode, voiceStatus.providerId])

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

        <VoiceStatusBar voice={voice} t={t} />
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
                : shownDetail === null
                  ? <p className={styles.muted}>{t('detail.empty')}</p>
                  : (
                    <DrillWorkspace
                      key={shownDetail.id}
                      detail={shownDetail}
                      stageLabel={stageOf(shownDetail.stage)}
                      wpm={wpm}
                      t={t}
                      voice={drillVoice}
                      onWpmChange={changeWpm}
                      onSubmit={(submission) => {
                        if (activeDeck !== null) submitAttempt(activeDeck.id, submission)
                      }}
                      review={reviewKey === null ? undefined : reviews.get(reviewKey)}
                      onRetry={() => { if (reviewKey !== null) retryAttempt(reviewKey) }}
                      onNavigate={navigate}
                    />
                  )}
        </div>
      </div>
    </section>
  )
}
