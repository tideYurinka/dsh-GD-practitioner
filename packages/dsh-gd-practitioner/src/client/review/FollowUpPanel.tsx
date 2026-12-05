/**
 * Post-review follow-up panel: the frozen Turn 1 verdict, the learner's stored
 * answer, the prior conversation, the voice question's unfocused draft, the
 * streamed reply, the personal review note, and the re-drill action.
 *
 * The drill machine owns the phase and the draft text, so Space/Enter behaviour
 * stays with the workspace's single keyboard handler; the panel owns only the
 * note editor's local state.
 */
import { useEffect, useId, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'

import { MAX_ATTEMPT_NOTE_LENGTH, type AttemptDetail, type FollowUpMessage } from '../../shared/contract.js'
import type { DrillTranslate } from '../remote-port.js'
import { formatSeconds, type DrillPhase } from '../drill/machine.js'
import styles from './AttemptReview.module.css'

/** Props of the follow-up panel. */
export interface FollowUpPanelProps {
  t: DrillTranslate
  detail: AttemptDetail | null
  missing: boolean
  /** Cold-read, note-save, or stream failure reported by the Host. */
  error: string | null
  messages: readonly FollowUpMessage[]
  phase: DrillPhase
  draft: string
  /** The reply accumulated so far while `follow_up_streaming`. */
  reply: string
  /** Why the last recording or reply produced no answer. */
  notice: string | null
  savingNote: boolean
  onDraftChange: (text: string) => void
  onOpenDraft: () => void
  onSend: () => void
  onClearDraft: () => void
  onSaveNote: (note: string) => void
  /** Absent for an archived attempt, whose Scenario Card is no longer on disk. */
  onRedrill?: (() => void) | undefined
}

/** One conversation row, keyed by position because follow-ups carry no ids. */
function Conversation({ messages, t }: { messages: readonly FollowUpMessage[]; t: DrillTranslate }) {
  if (messages.length === 0) return null
  return (
    <ul className={styles.followUpLog} data-testid="gd-follow-up-log">
      {messages.map((message, index) => (
        <li key={`${message.role}-${String(index)}`} className={styles.followUpRow} data-role={message.role}>
          <span className={styles.followUpRole}>
            {message.role === 'user' ? t('followUp.you') : t('followUp.coach')}
          </span>
          <span className={styles.followUpText}>{message.text}</span>
        </li>
      ))}
    </ul>
  )
}

/**
 * Render the follow-up panel of the active attempt.
 * @param props - the cold-read detail, the conversation, the phase, and the handlers.
 */
export function FollowUpPanel({
  t,
  detail,
  missing,
  error,
  messages,
  phase,
  draft,
  reply,
  notice,
  savingNote,
  onDraftChange,
  onOpenDraft,
  onSend,
  onClearDraft,
  onSaveNote,
  onRedrill,
}: FollowUpPanelProps) {
  const draftId = useId()
  const noteId = useId()
  const [note, setNote] = useState('')
  const [savedNote, setSavedNote] = useState('')

  // A different attempt, or a note saved here, replaces the editor's baseline.
  useEffect(() => {
    setNote(detail?.attempt.userNote ?? '')
    setSavedNote(detail?.attempt.userNote ?? '')
  }, [detail?.attempt.id, detail?.attempt.userNote])

  const dirty = note.trim() !== savedNote.trim()

  const handleDraftKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape') {
      event.preventDefault()
      onClearDraft()
      return
    }
    if (event.key !== 'Enter' || event.shiftKey) return
    if (event.ctrlKey || event.metaKey || event.altKey || event.repeat) return
    event.preventDefault()
    onSend()
  }

  return (
    <section className={styles.followUp} data-testid="gd-follow-up" data-phase={phase}>
      <h3 className={styles.title}>{t('followUp.title')}</h3>

      {missing
        ? <p className={styles.status} data-testid="gd-follow-up-missing">{t('followUp.missing')}</p>
        : null}
      {error === null
        ? null
        : (
          <p className={styles.failure} role="alert" data-testid="gd-follow-up-error">
            {t('followUp.failed', { message: error })}
          </p>
        )}

      {detail === null
        ? null
        : (
          <>
            <p className={styles.followUpTimings} data-testid="gd-follow-up-timings">
              {t('followUp.timings', {
                wait: formatSeconds(detail.attempt.waitTimeMs),
                speak: formatSeconds(detail.attempt.speakingTimeMs),
              })}
            </p>
            <p className={styles.followUpAnswer} data-testid="gd-follow-up-answer">
              <span className={styles.sectionTitle}>{t('followUp.answerLabel')}: </span>
              {detail.attempt.editedTranscript}
            </p>
            <p className={styles.followUpVerdict} data-testid="gd-follow-up-verdict">
              {detail.attempt.evaluation?.rawMarkdown ?? t('followUp.noVerdict')}
            </p>
            <Conversation messages={messages} t={t} />
          </>
        )}

      {phase === 'follow_up_recording'
        ? <p className={styles.status} role="status" data-testid="gd-follow-up-recording">{t('followUp.recording')}</p>
        : null}

      {phase === 'follow_up_draft'
        ? (
          <section className={styles.followUpDraft}>
            <label className={styles.sectionTitle} htmlFor={draftId}>{t('followUp.draftLabel')}</label>
            <textarea
              id={draftId}
              className={styles.followUpBox}
              data-testid="gd-follow-up-draft"
              rows={2}
              value={draft}
              placeholder={t('followUp.draftPlaceholder')}
              onChange={(event) => { onDraftChange(event.target.value) }}
              onKeyDown={handleDraftKeyDown}
            />
            <p className={styles.hint}>{t('followUp.draftHint')}</p>
          </section>
        )
        : null}

      {phase === 'follow_up_streaming'
        ? (
          <p className={styles.followUpReply} data-testid="gd-follow-up-reply">
            {reply === '' ? t('followUp.thinking') : reply}
          </p>
        )
        : null}

      {notice === null
        ? null
        : <p className={styles.failure} role="alert" data-testid="gd-follow-up-notice">{notice}</p>}

      {phase === 'follow_up_ready'
        ? (
          <>
            <p className={styles.hint} data-testid="gd-follow-up-ready-hint">{t('followUp.readyHint')}</p>
            <button type="button" className={styles.secondary} data-testid="gd-follow-up-ask" onClick={onOpenDraft}>
              {t('followUp.ask')}
            </button>
          </>
        )
        : null}

      <section className={styles.followUpNote}>
        <label className={styles.sectionTitle} htmlFor={noteId}>{t('followUp.noteLabel')}</label>
        <textarea
          id={noteId}
          className={styles.followUpBox}
          data-testid="gd-follow-up-note"
          rows={2}
          maxLength={MAX_ATTEMPT_NOTE_LENGTH}
          value={note}
          placeholder={t('followUp.notePlaceholder')}
          onChange={(event) => { setNote(event.target.value) }}
        />
        <button
          type="button"
          className={styles.secondary}
          data-testid="gd-save-note"
          disabled={savingNote || !dirty}
          onClick={() => { onSaveNote(note) }}
        >
          {savingNote ? t('followUp.savingNote') : t('followUp.saveNote')}
        </button>
      </section>

      {onRedrill === undefined
        ? null
        : (
          <button type="button" className={styles.secondary} data-testid="gd-redrill" onClick={onRedrill}>
            {t('followUp.redrill')}
          </button>
        )}
    </section>
  )
}
