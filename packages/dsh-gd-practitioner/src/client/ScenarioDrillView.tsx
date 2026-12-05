/**
 * Scenario Drill workspace: a mode switcher, deck switcher, reload control, and
 * a stage-grouped scenario tree beside one scenario's drill workspace. Layout
 * fills the conversation view it is registered into, so the host composer stays
 * below it and only the panes scroll.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import type { DeckCatalog, DeckSummary, DrillAttempt, ScenarioDetail } from '../shared/contract.js'
import type { DrillSubmission, DrillWpm } from './drill/machine.js'
import { DEFAULT_DRILL_WPM, DRILL_CONSTANTS, toDrillWpm } from './drill/machine.js'
import { DrillWorkspace, type DrillVoiceConfig } from './drill/DrillWorkspace.js'
import { AttemptPlaybackPanel } from './review/AttemptPlaybackPanel.js'
import { attemptReviewKey, useAttemptReviews } from './review/use-attempt-reviews.js'
import styles from './ScenarioDrillView.module.css'
import type { DrillTranslate, GdPracticePort } from './remote-port.js'
import type { SpeechCatalogLike, SpeechPort } from './speech/speech-port.js'
import { deriveTree, type SortMode } from './tree/model.js'
import { ScenarioTree } from './tree/ScenarioTree.js'
import { useDrillAttempts } from './tree/use-drill-attempts.js'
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

/** Reading pace persisted in this browser; `null` when this browser holds no value. */
function readStoredWpm(): DrillWpm | null {
  try {
    const stored = window.localStorage.getItem(WPM_STORAGE_KEY)
    return stored === null ? null : toDrillWpm(stored)
  } catch {
    return null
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
  const [archivedId, setArchivedId] = useState<string | null>(null)
  const [sort, setSort] = useState<SortMode>('likelihood')
  const [hidePracticed, setHidePracticed] = useState(false)
  const [pane, setPane] = useState<DetailState>({ scenarioId: null, detail: null, error: null })
  const [wpm, setWpm] = useState<DrillWpm>(() => readStoredWpm() ?? DEFAULT_DRILL_WPM)
  const [configuredProviderId, setConfiguredProviderId] = useState<string | null>(null)
  /** The stored attempt whose frozen playback the pane shows, if any. */
  const [playbackId, setPlaybackId] = useState<string | null>(null)
  /** Whether this browser's pace is the reader's own choice, which the row must not override. */
  const paceChosen = useRef(false)

  // The voice preflight belongs to the whole view, not to one scenario card.
  const voice = useVoiceRuntime({ speech, audio, configuredProviderId })

  // Speech readiness and the row's default pace arrive together, so a browser
  // with no stored pace starts at the deck owner's value instead of a constant.
  useEffect(() => {
    if (port === undefined) return
    let cancelled = false
    void port.getPreferences().then((result) => {
      if (cancelled || !result.ok) return
      setConfiguredProviderId(result.value.speechProviderId)
      if (paceChosen.current || readStoredWpm() !== null) return
      setWpm(toDrillWpm(result.value.defaultWpm))
    })
    return () => { cancelled = true }
  }, [port])

  const { byScenario: reviews, submit: submitReview, retry: retryReview, reset: resetReview } = useAttemptReviews(port)

  const loadCatalog = useCallback(async (reload: boolean, quiet = false): Promise<void> => {
    if (port === undefined) return
    if (!quiet) setBusy(true)
    setListError(null)
    const result = reload
      ? await port.reloadDecks(parentSessionId)
      : await port.listDecks(parentSessionId)
    setBusy(false)
    if (!result.ok) {
      setListError(result.error.message)
      return
    }
    setCatalog(result.value)
    setDeckId(current => result.value.decks.some(deck => deck.id === current)
      ? current
      : result.value.decks[0]?.id ?? null)
  }, [parentSessionId, port])

  useEffect(() => { void loadCatalog(false) }, [loadCatalog])

  const activeDeck = useMemo<DeckSummary | null>(
    () => catalog?.decks.find(deck => deck.id === deckId) ?? null,
    [catalog, deckId],
  )

  useEffect(() => {
    setScenarioId(current => activeDeck?.scenarios.some(scenario => scenario.id === current)
      ? current
      : activeDeck?.scenarios[0]?.id ?? null)
    setArchivedId(null)
    setPlaybackId(null)
  }, [activeDeck])

  const activeScenarioId = activeDeck === null ? null : scenarioId

  // Another view's write lands here as a fresh attempt window, and a deck reload
  // reaches every open tab through the same stream.
  const { attempts, refresh: refreshAttempts } = useDrillAttempts(
    port,
    activeDeck?.id ?? null,
    () => { void loadCatalog(false, true) },
  )

  const tree = useMemo(() => deriveTree(activeDeck, attempts, {
    sort,
    hidePracticed,
    activeScenarioId,
  }), [activeDeck, activeScenarioId, attempts, hidePracticed, sort])

  useEffect(() => {
    if (port === undefined || activeDeck === null || activeScenarioId === null) {
      setPane({ scenarioId: null, detail: null, error: null })
      return
    }
    let cancelled = false
    void (async () => {
      const result = await port.getScenarioDetail(activeDeck.id, activeScenarioId, parentSessionId)
      if (cancelled) return
      setPane(result.ok
        ? { scenarioId: activeScenarioId, detail: result.value, error: null }
        : { scenarioId: activeScenarioId, detail: null, error: result.error.message })
    })()
    return () => { cancelled = true }
  }, [parentSessionId, port, activeDeck, activeScenarioId])

  const changeWpm = useCallback((next: DrillWpm) => {
    paceChosen.current = true
    setWpm(next)
    try {
      window.localStorage.setItem(WPM_STORAGE_KEY, String(next))
    } catch {
      // A blocked storage area only costs the persisted preference, never the drill.
    }
  }, [])

  const submitAttempt = useCallback((deckId: string, submission: DrillSubmission) => {
    submitReview(deckId, submission, parentSessionId)
  }, [parentSessionId, submitReview])

  const retryAttempt = useCallback((reviewKey: string) => {
    retryReview(reviewKey, parentSessionId)
  }, [parentSessionId, retryReview])

  // Leaving a stored attempt's playback for a live card never keeps the frozen
  // pane: the drilled scenario is what the reader asked to see.
  const selectScenario = useCallback((next: string) => {
    setArchivedId(null)
    setPlaybackId(null)
    setScenarioId(next)
  }, [])

  const selectArchived = useCallback((next: string) => {
    setPlaybackId(null)
    setArchivedId(next)
  }, [])

  const navigate = useCallback((direction: -1 | 1) => {
    setArchivedId(null)
    setPlaybackId(null)
    setScenarioId(current => {
      if (current === null) return current
      const index = tree.visible.findIndex(row => row.ref.id === current)
      return tree.visible[index + direction]?.ref.id ?? current
    })
  }, [tree.visible])

  const deleteAttempt = useCallback((attemptId: string) => {
    if (port === undefined) return
    if (playbackId === attemptId) setPlaybackId(null)
    void (async () => {
      const result = await port.deleteDrillAttempt(attemptId)
      if (result.ok) refreshAttempts()
    })()
  }, [playbackId, port, refreshAttempts])

  const warnings = catalog?.warnings ?? []
  const stageOf = (stageId: string): string | undefined =>
    activeDeck?.stages.find(stage => stage.id === stageId)?.label
  const pendingDetail = pane.scenarioId !== activeScenarioId
  const shownDetail = pane.error === null && !pendingDetail ? pane.detail : null
  const reviewKey = activeDeck === null || shownDetail === null
    ? null
    : attemptReviewKey(activeDeck.id, shownDetail.id)

  /** Re-drill forgets the visible verdict; the Host appends a fresh attempt. */
  const reDrill = useCallback(() => {
    if (reviewKey !== null) resetReview(reviewKey)
  }, [resetReview, reviewKey])

  // A stored attempt plays back cold, and its card may have left the deck after
  // the attempt was recorded, which is exactly what the archived group holds.
  const playbackAttempt = playbackId === null
    ? undefined
    : attempts.find(attempt => attempt.id === playbackId)
  const playbackArchived = playbackAttempt !== undefined && activeDeck !== null
    && !activeDeck.scenarios.some(scenario => scenario.id === playbackAttempt.scenarioId)

  /** Start a brand-new attempt from one historical one, when its card still exists. */
  const redrillFromHistory = useCallback((attempt: DrillAttempt) => {
    if (activeDeck === null) return
    if (!activeDeck.scenarios.some(scenario => scenario.id === attempt.scenarioId)) return
    resetReview(attemptReviewKey(activeDeck.id, attempt.scenarioId))
    setArchivedId(null)
    setPlaybackId(null)
    setScenarioId(attempt.scenarioId)
  }, [activeDeck, resetReview])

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

  // The overlay marker is what makes the host pin this view to the scrollport;
  // without it the view grows to its content and its zones fall below the fold.
  return (
    <section
      className={styles.workspace}
      data-testid="gd-workspace"
      data-conversation-composer-overlay=""
    >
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
        <ScenarioTree
          t={t}
          catalog={catalog}
          deck={activeDeck}
          derivation={tree}
          listError={listError}
          activeScenarioId={activeScenarioId}
          activeArchivedId={archivedId}
          activeAttemptId={playbackId}
          sort={sort}
          hidePracticed={hidePracticed}
          onSortChange={setSort}
          onHidePracticedChange={setHidePracticed}
          onSelectScenario={selectScenario}
          onSelectArchived={selectArchived}
          onSelectAttempt={setPlaybackId}
          onDeleteAttempt={deleteAttempt}
        />

        <div className={styles.pane}>
          {port === undefined
            ? <p className={styles.muted}>{t('state.unavailable')}</p>
            : playbackId !== null
              ? (
                <AttemptPlaybackPanel
                  key={playbackId}
                  t={t}
                  port={port}
                  attemptId={playbackId}
                  archived={playbackArchived}
                  onRedrill={redrillFromHistory}
                />
              )
              : archivedId !== null
                ? (
                  <p className={styles.muted} data-testid="gd-archived-pane">
                    {t('tree.archivedMissing')}
                  </p>
                )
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
                        port={port}
                        onRedrill={reDrill}
                        onNavigate={navigate}
                      />
                    )}
        </div>
      </div>
    </section>
  )
}
