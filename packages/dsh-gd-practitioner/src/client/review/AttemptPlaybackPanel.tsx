/**
 * Cold playback of one stored Drill Attempt selected in the scenario tree.
 *
 * The attempt plays back from its own record and its Coach Session log: the
 * frozen timings, the answer it kept, the Turn 1 verdict, the prior follow-up
 * conversation, and the personal note. Selecting an attempt never wakes an
 * Agent; only sending a question resumes the Coach Session.
 *
 * The panel reuses the follow-up loop's state and view, so a stored attempt
 * behaves exactly like the one that just settled. It renders a small local
 * phase instead of the drill machine's, because no turn is being taken here.
 */
import { useCallback, useState } from 'react'

import type { DrillAttempt } from '../../shared/contract.js'
import type { DrillTranslate, GdPracticePort } from '../remote-port.js'
import styles from './AttemptReview.module.css'
import { FollowUpPanel } from './FollowUpPanel.js'
import { useFollowUp } from './use-follow-up.js'

/** The phases a playback needs: ready, drafting, and the coach answering. */
type PlaybackPhase = 'follow_up_ready' | 'follow_up_draft' | 'follow_up_streaming'

/** Props of the historical playback panel. */
export interface AttemptPlaybackPanelProps {
  t: DrillTranslate
  port: GdPracticePort
  /** Stored attempt to replay. */
  attemptId: string
  /** The attempt's Scenario Card left the deck, so there is nothing to re-drill. */
  archived: boolean
  /** Present only while the attempt's card is still loaded. */
  onRedrill?: ((attempt: DrillAttempt) => void) | undefined
}

/**
 * Render one stored attempt as a read-only replay plus its follow-up loop.
 * @param props - the attempt, the Host port, and the re-drill action.
 */
export function AttemptPlaybackPanel({
  t,
  port,
  attemptId,
  archived,
  onRedrill,
}: AttemptPlaybackPanelProps) {
  const followUp = useFollowUp({ port, attemptId })
  const [phase, setPhase] = useState<PlaybackPhase>('follow_up_ready')
  const [draft, setDraft] = useState('')
  const [reply, setReply] = useState('')
  const [notice, setNotice] = useState<string | null>(null)

  const openDraft = useCallback(() => {
    setPhase('follow_up_draft')
    setDraft('')
    setReply('')
    setNotice(null)
  }, [])

  const clearDraft = useCallback(() => {
    setPhase('follow_up_ready')
    setDraft('')
    setNotice(null)
  }, [])

  const send = useCallback(() => {
    const question = draft.trim()
    if (question === '') {
      setNotice(t('notice.emptyResponse'))
      return
    }
    setPhase('follow_up_streaming')
    setDraft('')
    setReply('')
    setNotice(null)
    void followUp.send(question, text => { setReply(current => current + text) }).then((outcome) => {
      if (outcome.kind === 'aborted') return
      setPhase('follow_up_ready')
      if (outcome.kind === 'failed') setNotice(outcome.message)
    })
  }, [draft, followUp, t])

  const detail = followUp.detail
  return (
    <section className={styles.playback} data-testid="gd-attempt-playback" data-attempt-id={attemptId}>
      <header className={styles.playbackHeader}>
        <h2 className={styles.playbackTitle}>
          {detail?.attempt.scenarioSnapshot.title ?? t('history.title')}
        </h2>
        <p className={styles.playbackMeta}>
          {archived ? t('history.archived') : t('history.hint')}
        </p>
      </header>
      {detail === null && !followUp.missing && followUp.error === null
        ? <p className={styles.status}>{t('state.loadingScenario')}</p>
        : (
          <FollowUpPanel
            t={t}
            detail={detail}
            missing={followUp.missing}
            error={followUp.error}
            messages={followUp.messages}
            phase={phase}
            draft={draft}
            reply={reply}
            notice={notice}
            savingNote={followUp.savingNote}
            onDraftChange={setDraft}
            onOpenDraft={openDraft}
            onSend={send}
            onClearDraft={clearDraft}
            onSaveNote={note => { void followUp.saveNote(note) }}
            onRedrill={onRedrill === undefined || archived || detail === null
              ? undefined
              : () => { onRedrill(detail.attempt) }}
          />
        )}
    </section>
  )
}
