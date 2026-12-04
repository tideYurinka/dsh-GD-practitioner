/**
 * Cold playback of one historical Drill Attempt: frozen timers, the immutable
 * scenario snapshot, the submitted transcript, the stored Turn 1 review, the
 * Session follow-up history, and the personal note.
 *
 * Opening this pane never wakes the Coach Agent; only asking a follow-up does.
 */
import { useEffect, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { GdPracticeApi } from './api'
import { formatSpeaking, formatWait, speakingTone, waitTone } from './drill'
import type { DrillVoice } from './DrillWorkspace'
import { FollowUpPanel } from './FollowUpPanel'
import { useFollowUp, useFollowUpPress } from './follow-up'
import { NS } from './locale'
import { ReviewMarkdown } from './review'
import styles from './ScenarioDrillView.module.css'

export interface DrillPlaybackProps {
  api: GdPracticeApi
  attemptId: string
  /** Voice ports; absent means typing the follow-up question. */
  voice?: DrillVoice
  onClose: () => void
  onNavigate: (direction: -1 | 1) => void
  onReDrill: (deckId: string, scenarioId: string) => void
  t: PropsLocale<typeof NS>['t']
}

export function DrillPlayback({
  api,
  attemptId,
  voice,
  onClose,
  onNavigate,
  onReDrill,
  t,
}: DrillPlaybackProps): ReactNode {
  const followUp = useFollowUp({ api, attemptId, enabled: true, voice, t })
  const containerRef = useRef<HTMLElement | null>(null)
  const [reDrillable, setReDrillable] = useState(false)
  const attempt = followUp.detail?.attempt

  useEffect(() => {
    containerRef.current?.focus({ preventScroll: true })
  }, [])

  useEffect(() => {
    // The draft must stay unfocused so a single Space press sends it.
    if (followUp.phase === 'draft') containerRef.current?.focus({ preventScroll: true })
  }, [followUp.phase])

  useEffect(() => {
    if (attempt === undefined) return undefined
    let live = true
    api.getScenarioDetail(attempt.deckId, attempt.scenarioId)
      .then(() => { if (live) setReDrillable(true) })
      .catch(() => { if (live) setReDrillable(false) })
    return () => { live = false }
  }, [api, attempt?.deckId, attempt?.scenarioId])

  const press = useFollowUpPress(followUp, () => { onNavigate(1) })

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.ctrlKey || event.metaKey || event.altKey) return
    if (event.repeat) return
    const target = event.target
    if (target instanceof HTMLElement
      && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA'
        || target.tagName === 'SELECT' || target.isContentEditable)) return
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      if (followUp.phase === 'draft' || followUp.phase === 'recording') return
      event.preventDefault()
      onNavigate(event.key === 'ArrowLeft' ? -1 : 1)
      return
    }
    press.onKeyDown(event)
  }

  if (attempt === undefined) {
    return (
      <section
        ref={(element) => { containerRef.current = element }}
        className={styles.drill}
        data-testid="gd-playback"
        data-status="loading"
        tabIndex={0}
      >
        {followUp.error === undefined
          ? <p className={styles.status} role="status">{t('loading.detail')}</p>
          : <p className={styles.errorBox} role="alert">{followUp.error}</p>}
      </section>
    )
  }

  const tone = speakingTone(attempt.speakingTimeMs)
  return (
    <section
      ref={(element) => { containerRef.current = element }}
      className={styles.drill}
      data-testid="gd-playback"
      data-status={attempt.status}
      aria-label={attempt.scenarioSnapshot.title}
      tabIndex={0}
      onKeyDown={handleKeyDown}
      onKeyUp={press.onKeyUp}
    >
      <header className={styles.timerBar}>
        <div
          className={styles.timer}
          data-testid="gd-timer"
          data-tone={tone}
          aria-label={t('timer.speaking')}
        >
          {formatSpeaking(attempt.speakingTimeMs)}
        </div>
        <div className={styles.timerAside}>
          <span
            className={styles.frozenWait}
            data-testid="gd-frozen-wait"
            data-tone={waitTone(attempt.waitTimeMs)}
          >
            {t('timer.frozenWait', { value: formatWait(attempt.waitTimeMs) })}
          </span>
          <span className={styles.voiceHint}>{t('playback.title')}</span>
        </div>
      </header>

      <div className={styles.scrollWrap}>
        <div className={styles.scrollPane} data-testid="gd-scroll">
          <article className={styles.drillContent}>
            <header className={styles.drillHeader}>
              <h2 className={styles.drillTitle}>{attempt.scenarioSnapshot.title}</h2>
              <p className={styles.drillMeta}>
                <span>{t('detail.stage')}: {attempt.scenarioSnapshot.stage}</span>
                <span>{attempt.scenarioSnapshot.interruptedEarly ? t('drill.interrupted') : t('playback.title')}</span>
              </p>
            </header>

            <section className={styles.section}>
              <h3 className={styles.sectionTitle}>{t('playback.transcript')}</h3>
              <p className={styles.paragraph} data-testid="gd-playback-transcript">
                {attempt.editedTranscript}
              </p>
            </section>

            <section className={styles.section} data-testid="gd-review-panel" data-status={attempt.status}>
              <h3 className={styles.sectionTitle}>{t('review.title')}</h3>
              {attempt.evaluation === undefined
                ? (
                  <p className={styles.status} role="status">
                    {attempt.status === 'failed' ? t('review.failed') : t('playback.evaluating')}
                  </p>
                )
                : <ReviewMarkdown markdown={attempt.evaluation.rawMarkdown} />}
            </section>

            <FollowUpPanel followUp={followUp} t={t} press={press} />

            {reDrillable
              ? null
              : <p className={styles.hint}>{t('playback.archived')}</p>}
          </article>
        </div>
      </div>

      <footer className={styles.dock}>
        <button type="button" className={styles.auxButton} data-testid="gd-playback-close" onClick={onClose}>
          {t('playback.close')}
        </button>
        <div />
        {reDrillable
          ? (
            <button
              type="button"
              className={styles.auxButton}
              data-testid="gd-redrill"
              onClick={() => { onReDrill(attempt.deckId, attempt.scenarioId) }}
            >
              {t('playback.reDrill')}
            </button>
          )
          : <div />}
        <div />
        <button type="button" className={styles.navButton} data-testid="gd-next" onClick={() => { onNavigate(1) }}>
          {t('action.next')}{' '}
          <kbd className={followUp.phase === 'ready' ? styles.kbdActive : styles.kbd}>
            {followUp.phase === 'ready' ? 'Space' : '→'}
          </kbd>
        </button>
      </footer>
    </section>
  )
}
