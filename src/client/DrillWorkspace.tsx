/**
 * Three-zone drill workspace for one Scenario Card: the fixed timer bar, the
 * independently scrolling content pane with Agent-style sticky auto-scroll,
 * and the fixed-coordinate action dock. The scenario id is the React key, so a
 * card switch remounts this workspace and resets every drill-local timer.
 */
import { useEffect, useReducer, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { ScenarioDetail, SpeakingCardView } from '../deck/view'
import {
  DRILL_CONSTANTS,
  createDrillState,
  drillReducer,
  formatSpeaking,
  formatWait,
  isArrowBlocked,
  revealedText,
  revealDelayMs,
  speakingTone,
  waitTone,
  type DrillSubmission,
} from './drill'
import { NS } from './locale'
import type { RevealWpm } from './preferences'
import styles from './ScenarioDrillView.module.css'

/** Distance from the bottom that still counts as "following" the stream. */
const NEAR_BOTTOM_PX = 48

export interface DrillWorkspaceProps {
  deckId: string
  detail: ScenarioDetail
  wpm: RevealWpm
  canPrevious: boolean
  canNext: boolean
  onSubmitAttempt?: (submission: DrillSubmission) => void
  onNavigate: (direction: -1 | 1) => void
  t: PropsLocale<typeof NS>['t']
}

export function DrillWorkspace({
  deckId,
  detail,
  wpm,
  canPrevious,
  canNext,
  onSubmitAttempt,
  onNavigate,
  t,
}: DrillWorkspaceProps): ReactNode {
  const [state, dispatch] = useReducer(drillReducer, {
    deckId,
    scenarioId: detail.scenario.id,
    latestTurnText: detail.latestTurn.text,
  }, createDrillState)
  const words = state.words

  const containerRef = useRef<HTMLElement | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const responseRef = useRef<HTMLTextAreaElement | null>(null)
  const primaryRef = useRef<HTMLButtonElement | null>(null)
  const comprehensionStartedAt = useRef(0)
  const waitStartedAt = useRef(0)
  const speakingStartedAt = useRef(0)
  const shouldAutoScroll = useRef(true)
  const reportedSubmission = useRef<DrillSubmission | undefined>(undefined)
  const mounted = useRef(false)
  const [showBackToBottom, setShowBackToBottom] = useState(false)

  useEffect(() => {
    comprehensionStartedAt.current = Date.now()
    containerRef.current?.focus({ preventScroll: true })
  }, [])

  useEffect(() => {
    if (state.phase !== 'revealing') return
    const timer = window.setTimeout(() => {
      dispatch({ type: 'ADVANCE_REVEAL' })
    }, revealDelayMs(words[state.revealedWordCount - 1], wpm))
    return () => { window.clearTimeout(timer) }
  }, [state.phase, state.revealedWordCount, wpm, words])

  useEffect(() => {
    if (state.phase !== 'waiting') return
    waitStartedAt.current = Date.now()
    const timer = window.setInterval(() => {
      dispatch({ type: 'TICK_WAIT', waitTimeMs: Math.max(0, Date.now() - waitStartedAt.current) })
    }, 100)
    return () => { window.clearInterval(timer) }
  }, [state.phase])

  useEffect(() => {
    if (state.phase !== 'speaking') return
    speakingStartedAt.current = Date.now()
    const timer = window.setInterval(() => {
      const elapsed = Math.max(0, Date.now() - speakingStartedAt.current)
      if (elapsed >= DRILL_CONSTANTS.MAX_SPEAKING_MS) {
        window.clearInterval(timer)
        dispatch({ type: 'TICK_SPEAKING', speakingTimeMs: DRILL_CONSTANTS.MAX_SPEAKING_MS })
        return
      }
      dispatch({ type: 'TICK_SPEAKING', speakingTimeMs: elapsed })
    }, 100)
    return () => { window.clearInterval(timer) }
  }, [state.phase])

  useEffect(() => {
    if (state.phase !== 'speaking') return
    responseRef.current?.focus({ preventScroll: true })
  }, [state.phase])

  useEffect(() => {
    if (state.submission === undefined) return
    containerRef.current?.focus({ preventScroll: true })
  }, [state.submission])

  useEffect(() => {
    const submission = state.submission
    if (submission === undefined || reportedSubmission.current === submission) return
    reportedSubmission.current = submission
    onSubmitAttempt?.(submission)
  }, [state.submission, onSubmitAttempt])

  const contentKey = [
    state.phase,
    state.revealedWordCount,
    state.drawerOpen ? 'open' : 'closed',
    state.openScriptCardIds.join(','),
    state.openSourceIds.join(','),
    state.submission === undefined ? '' : 'submitted',
  ].join('|')

  useEffect(() => {
    if (!mounted.current) {
      mounted.current = true
      return
    }
    const pane = scrollRef.current
    if (pane === null) return
    if (shouldAutoScroll.current) {
      pane.scrollTop = pane.scrollHeight
      setShowBackToBottom(false)
      return
    }
    setShowBackToBottom(pane.scrollHeight - pane.scrollTop - pane.clientHeight > NEAR_BOTTOM_PX)
  }, [contentKey])

  const handleScroll = (): void => {
    const pane = scrollRef.current
    if (pane === null) return
    const distance = pane.scrollHeight - pane.scrollTop - pane.clientHeight
    shouldAutoScroll.current = distance <= NEAR_BOTTOM_PX
    setShowBackToBottom(!shouldAutoScroll.current && pane.scrollHeight > pane.clientHeight)
  }

  const backToBottom = (): void => {
    const pane = scrollRef.current
    if (pane !== null) pane.scrollTop = pane.scrollHeight
    shouldAutoScroll.current = true
    setShowBackToBottom(false)
    containerRef.current?.focus({ preventScroll: true })
  }

  const finishComprehension = (): void => {
    const now = Date.now()
    dispatch({
      type: 'FINISH_COMPREHENDING',
      now,
      comprehensionTimeMs: Math.max(0, now - comprehensionStartedAt.current),
    })
  }

  const startSpeaking = (): void => {
    dispatch({ type: 'START_SPEAKING', waitTimeMs: Math.max(0, Date.now() - waitStartedAt.current) })
  }

  const interruptReveal = (): void => {
    dispatch({ type: 'INTERRUPT_REVEAL', now: Date.now() })
  }

  const submit = (): void => {
    if (state.phase !== 'speaking' || state.draft.trim() === '') {
      responseRef.current?.focus({ preventScroll: true })
      return
    }
    dispatch({ type: 'SUBMIT', speakingTimeMs: Math.max(0, Date.now() - speakingStartedAt.current) })
  }

  const primary = ((): { label: string; run: (() => void) | undefined } => {
    switch (state.phase) {
      case 'comprehending': return { label: t('action.finishComprehension'), run: finishComprehension }
      case 'revealing': return { label: t('action.jumpIn'), run: interruptReveal }
      case 'waiting': return { label: t('action.startSpeaking'), run: startSpeaking }
      case 'speaking': return { label: t('action.submit'), run: submit }
      default: return { label: t('action.submitted'), run: undefined }
    }
  })()

  const isEditableTarget = (target: EventTarget | null): boolean => {
    if (!(target instanceof HTMLElement)) return false
    return target.tagName === 'INPUT'
      || target.tagName === 'TEXTAREA'
      || target.tagName === 'SELECT'
      || target.isContentEditable
  }

  const hasForegroundModal = (): boolean => {
    for (const dialog of document.querySelectorAll('[role="dialog"][aria-modal="true"]')) {
      if (dialog.getAttribute('aria-hidden') === 'true' || dialog.hasAttribute('hidden')) continue
      return true
    }
    return false
  }

  const handleViewKeyDown = (event: ReactKeyboardEvent<HTMLElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.ctrlKey || event.metaKey || event.altKey) return
    if (isEditableTarget(event.target)) return
    if (hasForegroundModal()) return
    if (event.repeat) return

    const space = event.key === ' ' || event.code === 'Space'
    if (space) {
      const target = event.target
      const otherControlFocused = target instanceof HTMLElement
        && target.tagName === 'BUTTON'
        && target !== primaryRef.current
      if (otherControlFocused) return
      event.preventDefault()
      if (state.phase !== 'speaking') primary.run?.()
      return
    }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      if (isArrowBlocked(state.phase)) return
      event.preventDefault()
      onNavigate(event.key === 'ArrowLeft' ? -1 : 1)
    }
  }

  const handleResponseKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.currentTarget.blur()
      containerRef.current?.focus({ preventScroll: true })
      return
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault()
      submit()
    }
  }

  const timed = state.phase === 'speaking' || state.phase === 'evaluating'
  const timerValue = state.phase === 'waiting'
    ? formatWait(state.waitTimeMs)
    : timed ? formatSpeaking(state.speakingTimeMs) : '0.0s'
  const tone = state.phase === 'waiting'
    ? waitTone(state.waitTimeMs)
    : timed ? speakingTone(state.speakingTimeMs) : 'neutral'
  const timerLabel = state.phase === 'waiting'
    ? t('timer.wait')
    : timed ? t('timer.speaking') : t('timer.idle')
  const arrowsBlocked = isArrowBlocked(state.phase)

  return (
    <section
      ref={(element) => { containerRef.current = element }}
      className={styles.drill}
      data-testid="gd-drill"
      data-phase={state.phase}
      aria-label={detail.scenario.title}
      tabIndex={0}
      onKeyDown={handleViewKeyDown}
    >
      <header className={styles.timerBar}>
        <div className={styles.timer} data-testid="gd-timer" data-tone={tone} aria-label={timerLabel}>
          {timerValue}
        </div>
        {timed
          ? (
            <span
              className={styles.frozenWait}
              data-testid="gd-frozen-wait"
              data-tone={waitTone(state.waitTimeMs)}
            >
              {t('timer.frozenWait', { value: formatWait(state.waitTimeMs) })}
            </span>
          )
          : null}
      </header>

      <div className={styles.scrollWrap}>
        <div className={styles.scrollPane} ref={scrollRef} data-testid="gd-scroll" onScroll={handleScroll}>
          <article className={styles.drillContent}>
            <header className={styles.drillHeader}>
              <h2 className={styles.drillTitle}>{detail.scenario.title}</h2>
              <p className={styles.drillMeta}>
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

            {state.phase !== 'comprehending'
              ? (
                <section className={styles.section}>
                  <div className={styles.latestTurnHeader}>
                    <h3 className={styles.sectionTitle}>
                      {t('detail.latestTurn')} · {detail.latestTurn.speaker}
                    </h3>
                    {state.interruptedEarly
                      ? <span className={styles.interruptMark}>{t('drill.interrupted')}</span>
                      : null}
                  </div>
                  <p
                    className={styles.latestTurn}
                    data-testid="gd-latest-text"
                    data-interrupted={state.interruptedEarly ? 'true' : 'false'}
                  >
                    {revealedText(state)}
                  </p>
                </section>
              )
              : null}

            {state.phase !== 'comprehending' ? (
              <section className={styles.section}>
                <button
                  type="button"
                  className={styles.drawerToggle}
                  aria-expanded={state.drawerOpen}
                  onClick={() => { dispatch({ type: 'TOGGLE_DRAWER' }) }}
                >
                  {t('cards.title', { count: detail.speakingCards.length })}
                </button>
                {state.drawerOpen
                  ? (
                    <ul className={styles.cardList}>
                      {detail.speakingCards.map(card => (
                        <SpeakingCardItem
                          key={card.id}
                          card={card}
                          a4Title={detail.a4Title}
                          openScript={state.openScriptCardIds.includes(card.id)}
                          openSourceIds={state.openSourceIds}
                          onToggleScript={() => { dispatch({ type: 'TOGGLE_SCRIPT', cardId: card.id }) }}
                          onToggleSource={(sourceId) => { dispatch({ type: 'TOGGLE_SOURCE', sourceId }) }}
                          t={t}
                        />
                      ))}
                    </ul>
                  )
                  : null}
              </section>
            ) : null}

            {state.phase === 'speaking'
              ? (
                <section className={styles.section}>
                  <h3 className={styles.sectionTitle}>{t('drill.response')}</h3>
                  <textarea
                    ref={responseRef}
                    className={styles.responseInput}
                    aria-label={t('drill.response')}
                    placeholder={t('drill.placeholder')}
                    value={state.draft}
                    onChange={(event) => { dispatch({ type: 'UPDATE_DRAFT', text: event.target.value }) }}
                    onKeyDown={handleResponseKeyDown}
                  />
                  <p className={styles.hint}>{t('drill.submitHint')}</p>
                </section>
              )
              : null}

            {state.submission !== undefined
              ? (
                <section className={styles.section} data-testid="gd-submitted">
                  <h3 className={styles.sectionTitle}>{t('drill.recorded')}</h3>
                  <p className={styles.paragraph}>{state.submission.editedTranscript}</p>
                </section>
              )
              : null}
          </article>
        </div>
        {showBackToBottom
          ? (
            <button
              type="button"
              className={styles.backToBottom}
              data-testid="gd-back-to-bottom"
              onClick={backToBottom}
            >
              {t('scroll.backToBottom')}
            </button>
          )
          : null}
      </div>

      <footer className={styles.dock} data-testid="gd-dock">
        <button
          type="button"
          className={styles.navButton}
          data-testid="gd-previous"
          disabled={arrowsBlocked || !canPrevious}
          onClick={() => { onNavigate(-1) }}
        >
          {t('action.previous')} <kbd className={styles.kbd}>←</kbd>
        </button>
        <div className={styles.auxSlot} data-testid="gd-aux-left">
          {state.phase === 'revealing'
            ? (
              <button
                type="button"
                className={styles.auxButton}
                data-testid="gd-skip-reveal"
                onClick={() => {
                  dispatch({ type: 'SKIP_REVEAL' })
                  containerRef.current?.focus({ preventScroll: true })
                }}
              >
                {t('action.skipReveal')}
              </button>
            )
            : null}
        </div>
        <button
          ref={primaryRef}
          type="button"
          className={styles.primaryButton}
          data-testid="gd-primary"
          data-state={state.phase}
          disabled={state.phase === 'evaluating'}
          onClick={() => { primary.run?.() }}
        >
          {primary.label}
        </button>
        <div className={styles.auxSlot} data-testid="gd-aux-right" />
        <button
          type="button"
          className={styles.navButton}
          data-testid="gd-next"
          disabled={arrowsBlocked || !canNext}
          onClick={() => { onNavigate(1) }}
        >
          {t('action.next')} <kbd className={styles.kbd}>→</kbd>
        </button>
      </footer>
    </section>
  )
}

interface SpeakingCardItemProps {
  card: SpeakingCardView
  a4Title: string | undefined
  openScript: boolean
  openSourceIds: readonly string[]
  onToggleScript: () => void
  onToggleSource: (sourceId: string) => void
  t: PropsLocale<typeof NS>['t']
}

function SpeakingCardItem({
  card,
  a4Title,
  openScript,
  openSourceIds,
  onToggleScript,
  onToggleSource,
  t,
}: SpeakingCardItemProps): ReactNode {
  const openSources = card.sources.filter(source => openSourceIds.includes(source.id))
  return (
    <li className={styles.card}>
      <div className={styles.cardHeader}>
        <code className={styles.moveType}>{card.moveType}</code>
        <span className={styles.tags}>
          {card.sources.map(source => (
            <button
              key={source.id}
              type="button"
              className={styles.tag}
              aria-expanded={openSourceIds.includes(source.id)}
              title={source.label}
              onClick={() => { onToggleSource(source.id) }}
            >
              {`[${source.tag}]`}
            </button>
          ))}
        </span>
        {card.a4Included
          ? <span className={styles.a4Badge} title={a4Title}>{t('detail.a4')}</span>
          : null}
      </div>
      <p className={styles.whenToUse}>{card.whenToUse}</p>
      <ul className={styles.outline}>
        {card.examOutline.map((bullet, index) => <li key={`${card.id}:${index}`}>{bullet}</li>)}
      </ul>
      {openSources.length > 0
        ? (
          <ul className={styles.sourceDetails}>
            {openSources.map(source => (
              <li key={source.id} className={styles.sourceDetail}>
                <span className={styles.sourceName}>{`[${source.tag}] ${source.label}`}</span>
                {source.spokenCitation === undefined
                  ? null
                  : <p className={styles.sourceLine}>{t('cards.spokenCitation')}: “{source.spokenCitation}”</p>}
                {source.a4Legend === undefined
                  ? null
                  : <p className={styles.sourceLine}>{t('cards.a4Legend')}: {source.a4Legend}</p>}
              </li>
            ))}
          </ul>
        )
        : null}
      <button
        type="button"
        className={styles.scriptToggle}
        aria-expanded={openScript}
        onClick={onToggleScript}
      >
        {openScript ? t('cards.hideScript') : t('cards.showScript')}
      </button>
      {openScript
        ? (
          <div className={styles.practiceScript}>
            <span className={styles.scriptLabel}>
              {t('detail.practiceScript')}
              {' · '}
              {t('detail.seconds', { seconds: card.practiceScript.estimatedSeconds })}
            </span>
            <p className={styles.paragraph}>{card.practiceScript.text}</p>
          </div>
        )
        : null}
    </li>
  )
}
