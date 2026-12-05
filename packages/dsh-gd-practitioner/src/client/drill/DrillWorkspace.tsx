/**
 * One scenario's keyboard-mode drill workspace: the fixed-height top timer bar,
 * the independently scrolling content pane with sticky auto-scroll, and the
 * fixed-height action dock.
 *
 * The dock is the geometric anchor of the drill: its centre column always holds
 * the same mounted primary button, and every other control lives in the two
 * side columns, so no phase, reveal tick, or card expansion can move it.
 */
import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type UIEvent as ReactUIEvent } from 'react'

import type { ScenarioDetail } from '../../shared/contract.js'
import type { DrillTranslate } from '../remote-port.js'
import styles from './DrillWorkspace.module.css'
import { SpeakingCardDrawer } from './SpeakingCardDrawer.js'
import {
  createDrillState,
  DRILL_CONSTANTS,
  DRILL_WPMS,
  formatSeconds,
  isArrowBlocked,
  isLatestTurnVisible,
  reduceDrill,
  revealedText,
  revealDelayMs,
  speakingBand,
  toDrillWpm,
  waitBand,
  type DrillAction,
  type DrillNotice,
  type DrillPhase,
  type DrillSubmission,
  type DrillWpm,
  type TimerBand,
} from './machine.js'

/** Props of the drill workspace. */
export interface DrillWorkspaceProps {
  detail: ScenarioDetail
  stageLabel: string | undefined
  wpm: DrillWpm
  t: DrillTranslate
  onWpmChange: (wpm: DrillWpm) => void
  /** Hands one finished keyboard turn to the caller; persistence lands in a later slice. */
  onSubmit?: (submission: DrillSubmission) => void
  onNavigate: (direction: -1 | 1) => void
}

/** A scroll this close to the bottom still counts as following the stream. */
const STICKY_SLACK_PX = 8
/** Timer display refresh; the displayed value keeps one decimal. */
const TIMER_TICK_MS = 100

/** Whether a key event originated in a text field or a native control. */
function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  return target.closest('input, textarea, select, button, a[href], [contenteditable=""], [contenteditable="true"]') !== null
}

/** Whether a modal owns the foreground; the drill must not steal its keys. */
function hasForegroundModal(): boolean {
  return document.querySelector('[role="dialog"][aria-modal="true"]') !== null
}

/** IME composition and its legacy keyCode signal. */
function isComposing(event: ReactKeyboardEvent): boolean {
  // keyCode 229 is the legacy signal engines emit without isComposing.
  return event.nativeEvent.isComposing || event.keyCode === 229
}

/** Modifier chords belong to the host, never to the drill. */
function hasModifier(event: ReactKeyboardEvent): boolean {
  return event.ctrlKey || event.metaKey || event.altKey || event.nativeEvent.getModifierState('AltGraph')
}

/**
 * Primary button face per phase; a missing face means the turn was submitted
 * and the drill has nothing left to start. The button itself never remounts.
 */
const PRIMARY_FACES: Partial<Record<DrillPhase, { label: string; key: string }>> = {
  comprehending: { label: 'dock.finishComprehension', key: 'Space' },
  revealing: { label: 'dock.jumpIn', key: 'Space' },
  waiting: { label: 'dock.startSpeaking', key: 'Space' },
  speaking: { label: 'dock.submit', key: 'Enter' },
}

/** Localized copy for each guard notice. */
const NOTICE_LABELS: Record<DrillNotice, string> = {
  reveal_debounced: 'notice.revealDebounced',
  empty_response: 'notice.emptyResponse',
}

/** Timer value and colour band the top bar shows for the current phase. */
function timerFace(phase: DrillPhase, waitTimeMs: number, speakingTimeMs: number): {
  ms: number
  band: TimerBand
} {
  if (phase === 'waiting') return { ms: waitTimeMs, band: waitBand(waitTimeMs) }
  if (phase === 'speaking') return { ms: speakingTimeMs, band: speakingBand(speakingTimeMs) }
  return { ms: 0, band: 'muted' }
}

/**
 * Render the drill workspace for one scenario card.
 * @param props - the scenario, the persisted pace, and the view's ports.
 */
export function DrillWorkspace({
  detail,
  stageLabel,
  wpm,
  t,
  onWpmChange,
  onSubmit,
  onNavigate,
}: DrillWorkspaceProps) {
  const [state, setState] = useState(() => createDrillState({
    scenarioId: detail.id,
    latestTurnText: detail.latestTurn.text,
    wpm,
    now: Date.now(),
  }))
  const [response, setResponse] = useState('')
  const [sticky, setSticky] = useState(true)
  const responseId = useId()

  const containerRef = useRef<HTMLElement | null>(null)
  const paneRef = useRef<HTMLDivElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const responseRef = useRef('')
  const submittedRef = useRef<DrillSubmission | null>(null)

  const dispatch = useCallback((action: DrillAction) => {
    setState(current => reduceDrill(current, action))
  }, [])

  /** Return the keyboard to the drill so the next shortcut is not dead. */
  const focusDrill = useCallback(() => { containerRef.current?.focus() }, [])

  // The drill owns the keyboard while it is on screen.
  useEffect(() => { containerRef.current?.focus() }, [])

  // Paced reveal: one word per beat, then the response clock opens.
  useEffect(() => {
    if (state.phase !== 'revealing') return
    const delay = revealDelayMs(state)
    const timer = window.setTimeout(() => { dispatch({ type: 'advanceReveal', now: Date.now() }) }, delay)
    return () => { window.clearTimeout(timer) }
  }, [dispatch, state])

  // Wait latency and speaking length both tick against the phase entry clock.
  useEffect(() => {
    if (state.phase !== 'waiting' && state.phase !== 'speaking') return
    const enteredAt = state.phaseEnteredAt
    const phase = state.phase
    let autoStopped = false
    const timer = window.setInterval(() => {
      const elapsed = Date.now() - enteredAt
      if (phase === 'waiting') {
        dispatch({ type: 'tickWait', waitTimeMs: elapsed })
        return
      }
      if (elapsed < DRILL_CONSTANTS.MAX_SPEAKING_MS) {
        dispatch({ type: 'tickSpeaking', speakingTimeMs: elapsed })
        return
      }
      if (autoStopped) return
      autoStopped = true
      dispatch({ type: 'tickSpeaking', speakingTimeMs: DRILL_CONSTANTS.MAX_SPEAKING_MS })
      dispatch({ type: 'finishSpeaking', transcript: responseRef.current, now: Date.now() })
    }, TIMER_TICK_MS)
    return () => { window.clearInterval(timer) }
  }, [dispatch, state.phase, state.phaseEnteredAt])

  // Keyboard mode starts typing the moment the response clock opens.
  useEffect(() => {
    if (state.phase !== 'speaking') return
    textareaRef.current?.focus()
  }, [state.phase])

  // One submission per attempt, handed to the injected port.
  useEffect(() => {
    if (state.submission === null || state.submission === submittedRef.current) return
    submittedRef.current = state.submission
    focusDrill()
    onSubmit?.(state.submission)
  }, [focusDrill, onSubmit, state.submission])

  // Comprehension always starts at the top of the card.
  useEffect(() => {
    if (state.phase !== 'comprehending') return
    const pane = paneRef.current
    if (pane !== null) pane.scrollTop = 0
    setSticky(true)
  }, [state.phase])

  // Sticky auto-scroll: the live stream follows its newest content until the
  // reader scrolls away, which hands control back to them.
  useEffect(() => {
    if (state.phase === 'comprehending' || !sticky) return
    const pane = paneRef.current
    if (pane !== null) pane.scrollTop = pane.scrollHeight
  }, [response, state.phase, state.revealedWordCount, sticky])

  const changeWpm = useCallback((next: DrillWpm) => {
    onWpmChange(next)
    dispatch({ type: 'setWpm', wpm: next })
  }, [dispatch, onWpmChange])

  const submit = useCallback(() => {
    dispatch({ type: 'finishSpeaking', transcript: responseRef.current, now: Date.now() })
  }, [dispatch])

  const primary = useCallback(() => {
    switch (state.phase) {
      case 'comprehending':
        dispatch({ type: 'finishComprehending', now: Date.now() })
        focusDrill()
        return
      case 'revealing':
        dispatch({ type: 'interruptReveal', now: Date.now() })
        focusDrill()
        return
      case 'waiting': {
        const now = Date.now()
        dispatch({ type: 'startSpeaking', waitTimeMs: now - state.phaseEnteredAt, now })
        return
      }
      case 'speaking':
        submit()
        return
      default:
    }
  }, [dispatch, focusDrill, state.phase, state.phaseEnteredAt, submit])

  const handleKeyDown = useCallback((event: ReactKeyboardEvent<HTMLElement>) => {
    if (isComposing(event)) return
    if (hasModifier(event)) return
    if (event.repeat) return
    if (isEditableTarget(event.target)) return
    if (hasForegroundModal()) return

    switch (event.key) {
      case ' ':
        // Space is text inside the response box, never a page scroll.
        event.preventDefault()
        if (state.phase === 'speaking' || state.phase === 'evaluating') return
        primary()
        return
      case 'Enter':
        if (state.phase !== 'speaking') return
        event.preventDefault()
        submit()
        return
      case 'ArrowLeft':
        event.preventDefault()
        if (!isArrowBlocked(state.phase)) onNavigate(-1)
        return
      case 'ArrowRight':
        event.preventDefault()
        if (!isArrowBlocked(state.phase)) onNavigate(1)
        return
      default:
    }
  }, [onNavigate, primary, state.phase, submit])

  const handleResponseKeyDown = useCallback((event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (isComposing(event)) return
    if (hasForegroundModal()) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.currentTarget.blur()
      containerRef.current?.focus()
      return
    }
    if (event.key !== 'Enter' || event.shiftKey) return
    if (hasModifier(event) || event.repeat) return
    event.preventDefault()
    submit()
  }, [submit])

  const handleScroll = useCallback((event: ReactUIEvent<HTMLDivElement>) => {
    const pane = event.currentTarget
    const atBottom = pane.scrollHeight - pane.scrollTop - pane.clientHeight <= STICKY_SLACK_PX
    setSticky(atBottom)
  }, [])

  const backToBottom = useCallback(() => {
    const pane = paneRef.current
    if (pane !== null) pane.scrollTop = pane.scrollHeight
    setSticky(true)
  }, [])

  const timer = timerFace(state.phase, state.waitTimeMs, state.speakingTimeMs)
  const face = PRIMARY_FACES[state.phase]
  const revealedPrefix = revealedText(state)
  const cardsVisible = state.phase !== 'comprehending'

  return (
    <section
      ref={containerRef}
      className={styles.workspace}
      data-testid="gd-drill"
      data-phase={state.phase}
      tabIndex={0}
      onKeyDown={handleKeyDown}
    >
      <header className={styles.timerBar} data-testid="gd-timer-bar">
        <div className={styles.timerSide}>
          <span className={styles.phaseLabel}>{t(`phase.${state.phase}`)}</span>
          {state.notice === null
            ? null
            : <span className={styles.notice} data-testid="gd-notice">{t(NOTICE_LABELS[state.notice])}</span>}
        </div>
        <div className={styles.timerCenter}>
          <span className={styles.timer} data-testid="gd-timer" data-band={timer.band}>
            {formatSeconds(timer.ms)}
          </span>
          {state.phase === 'speaking'
            ? (
              <span className={styles.frozenWait} data-testid="gd-frozen-wait">
                {t('timer.waitFrozen', { seconds: formatSeconds(state.waitTimeMs) })}
              </span>
            )
            : null}
        </div>
        <div className={styles.timerSideEnd}>
          <label className={styles.wpm}>
            {t('wpm.label')}
            <select
              className={styles.wpmSelect}
              aria-label={t('wpm.label')}
              value={wpm}
              onChange={(event) => { changeWpm(toDrillWpm(event.target.value)) }}
            >
              {DRILL_WPMS.map(value => (
                <option key={value} value={value}>{t('wpm.option', { wpm: value })}</option>
              ))}
            </select>
          </label>
        </div>
      </header>

      <div className={styles.paneWrap}>
        <div className={styles.pane} ref={paneRef} onScroll={handleScroll} data-testid="gd-scroll">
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

            {isLatestTurnVisible(state)
              ? (
                <section className={styles.section}>
                  <h3 className={styles.sectionTitle}>
                    {t('detail.latestTurn')}
                    {state.interruptedEarly
                      ? <span className={styles.interrupted} data-testid="gd-interrupted">{t('reveal.interrupted')}</span>
                      : null}
                  </h3>
                  <div className={styles.latestTurn}>
                    <span className={styles.speaker}>{detail.latestTurn.speaker}</span>
                    <p className={styles.turnText} data-testid="gd-latest-turn">{revealedPrefix}</p>
                  </div>
                </section>
              )
              : null}

            {cardsVisible ? <SpeakingCardDrawer cards={detail.speakingCards} t={t} /> : null}

            {state.phase === 'speaking' || state.phase === 'evaluating'
              ? (
                <section className={styles.section}>
                  <label className={styles.sectionTitle} htmlFor={responseId}>{t('response.label')}</label>
                  <textarea
                    id={responseId}
                    ref={textareaRef}
                    className={styles.responseBox}
                    data-testid="gd-response"
                    rows={3}
                    value={response}
                    disabled={state.phase !== 'speaking'}
                    placeholder={t('response.placeholder')}
                    onChange={(event) => {
                      setResponse(event.target.value)
                      responseRef.current = event.target.value
                    }}
                    onKeyDown={handleResponseKeyDown}
                  />
                </section>
              )
              : null}
          </article>
        </div>

        {sticky
          ? null
          : (
            <button type="button" className={styles.backToBottom} onClick={backToBottom}>
              {t('scroll.backToBottom')}
            </button>
          )}
      </div>

      <footer className={styles.dock} data-testid="gd-dock">
        <div className={styles.dockSide}>
          <button
            type="button"
            className={styles.nav}
            disabled={isArrowBlocked(state.phase)}
            onClick={() => { onNavigate(-1) }}
          >
            {t('dock.previous')}<kbd className={styles.kbd}>←</kbd>
          </button>
          {state.phase === 'revealing'
            ? (
              <button
                type="button"
                className={styles.secondary}
                data-testid="gd-skip-reveal"
                onClick={() => {
                  dispatch({ type: 'skipReveal', now: Date.now() })
                  focusDrill()
                }}
              >
                {t('reveal.skip')}
              </button>
            )
            : null}
        </div>
        <div className={styles.dockCenter}>
          <button
            type="button"
            className={styles.primary}
            data-testid="gd-primary"
            disabled={face === undefined}
            onClick={primary}
          >
            {face === undefined ? t('dock.submitted') : t(face.label)}
            {face === undefined ? null : <kbd className={styles.kbd}>{face.key}</kbd>}
          </button>
        </div>
        <div className={styles.dockSideEnd}>
          <button
            type="button"
            className={styles.nav}
            disabled={isArrowBlocked(state.phase)}
            onClick={() => { onNavigate(1) }}
          >
            {t('dock.next')}<kbd className={styles.kbd}>→</kbd>
          </button>
        </div>
      </footer>
    </section>
  )
}
