/**
 * Post-evaluation Q&A panel: follow-up history, the voice/typed draft, the note
 * editor, and the hold-to-ask affordance. The live card and historical playback
 * share it so both surfaces behave identically.
 */
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { MAX_ATTEMPT_NOTE_CHARS } from '../attempt/model'
import { FOLLOW_UP_PHASE_ATTR, type FollowUpPress, type FollowUpSession } from './follow-up'
import { NS } from './locale'
import styles from './ScenarioDrillView.module.css'

export interface FollowUpPanelProps {
  followUp: FollowUpSession
  t: PropsLocale<typeof NS>['t']
  /** Pointer handlers power the panel's own hold-to-ask button. */
  press?: FollowUpPress
  /** The live card keeps its fixed dock button as the primary affordance. */
  showPrimary?: boolean
}

export function FollowUpPanel({ followUp, t, press, showPrimary = true }: FollowUpPanelProps): ReactNode {
  const { phase, messages, reply, canAsk } = followUp

  const primaryLabel = ((): string => {
    switch (phase) {
      case 'recording': return t('action.releaseToFinish')
      case 'draft': return t('followUp.send')
      case 'streaming': return t('followUp.streaming')
      case 'loading': return t('followUp.transcribing')
      default: return t('action.holdToAsk')
    }
  })()

  return (
    <section
      className={styles.section}
      data-testid="gd-follow-up"
      data-phase={FOLLOW_UP_PHASE_ATTR[phase]}
      data-ask={canAsk ? 'true' : 'false'}
    >
      <h3 className={styles.sectionTitle}>{t('followUp.title')}</h3>

      {messages.length === 0 && reply === ''
        ? <p className={styles.status}>{t('followUp.empty')}</p>
        : (
          <ul className={styles.followUpHistory} data-testid="gd-follow-up-history">
            {messages.map((message, index) => (
              <li
                key={`${message.role}:${index}`}
                className={styles.followUpMessage}
                data-role={message.role}
              >
                <span className={styles.speaker}>
                  {message.role === 'user' ? t('followUp.you') : t('followUp.coach')}
                </span>
                <span className={styles.turnText}>{message.text}</span>
              </li>
            ))}
            {reply === ''
              ? null
              : (
                <li className={styles.followUpMessage} data-role="assistant">
                  <span className={styles.speaker}>{t('followUp.coach')}</span>
                  <span className={styles.turnText} data-testid="gd-follow-up-reply">{reply}</span>
                </li>
              )}
          </ul>
        )}

      {canAsk && phase === 'recording'
        ? (
          <p className={styles.followUpRecording} data-testid="gd-follow-up-recording" role="status">
            {followUp.transcribing
              ? t('followUp.transcribing')
              : t('followUp.recording', { seconds: followUp.recordingSeconds })}
          </p>
        )
        : null}

      {followUp.hint !== undefined
        ? <span className={styles.voiceHint} data-testid="gd-voice-hint" role="status">{followUp.hint}</span>
        : null}
      {followUp.error !== undefined
        ? <p className={styles.transcriptError} role="alert">{followUp.error}</p>
        : null}

      {canAsk && phase === 'draft'
        ? (
          <>
            <textarea
              className={styles.responseInput}
              data-testid="gd-follow-up-draft"
              aria-label={t('followUp.title')}
              placeholder={t('followUp.placeholder')}
              value={followUp.draft}
              onChange={(event) => { followUp.setDraft(event.target.value) }}
              onKeyDown={(event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return
                if (event.key === 'Escape') {
                  event.preventDefault()
                  followUp.clearDraft()
                  return
                }
                if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
                  event.preventDefault()
                  followUp.send()
                }
              }}
            />
            <p className={styles.hint}>{t('followUp.draftHint')}</p>
          </>
        )
        : null}

      {canAsk && phase === 'ready'
        ? <p className={styles.hint}>{t('followUp.hint')}</p>
        : null}

      {showPrimary && canAsk
        ? (
          <button
            type="button"
            className={styles.primaryButton}
            data-testid="gd-follow-up-primary"
            data-state={phase}
            disabled={phase === 'streaming' || phase === 'loading'}
            onPointerDown={press?.onPointerDown}
            onPointerUp={press?.onPointerUp}
            // Dragging the pointer off the button cancels the recording instead
            // of turning an aborted hold into a question.
            onPointerCancel={() => { if (phase === 'recording') followUp.cancel() }}
            onPointerOut={() => { if (phase === 'recording') followUp.cancel() }}
            onClick={() => {
              if (phase === 'draft') followUp.send()
            }}
          >
            {primaryLabel}
          </button>
        )
        : null}

      <div className={styles.noteBlock}>
        <h4 className={styles.noteTitle}>{t('note.title')}</h4>
        <textarea
          className={styles.responseInput}
          data-testid="gd-user-note"
          aria-label={t('note.title')}
          placeholder={t('note.placeholder')}
          maxLength={MAX_ATTEMPT_NOTE_CHARS}
          value={followUp.note.note}
          onChange={(event) => { followUp.note.setNote(event.target.value) }}
        />
        <div className={styles.noteActions}>
          <button
            type="button"
            className={styles.auxButton}
            data-testid="gd-note-save"
            onClick={() => { void followUp.note.save() }}
          >
            {followUp.note.status === 'saving' ? t('note.saving') : t('note.save')}
          </button>
          {followUp.note.status === 'idle'
            ? null
            : (
              <span className={styles.voiceHint} data-testid="gd-note-status" role="status">
                {followUp.note.status === 'saved'
                  ? t('note.saved')
                  : followUp.note.status === 'error'
                    ? t('note.failed')
                    : t('note.saving')}
              </span>
            )}
          {followUp.note.error === undefined
            ? null
            : (
              <span className={styles.transcriptError} data-testid="gd-note-error" role="alert">
                {followUp.note.error}
              </span>
            )}
        </div>
      </div>
    </section>
  )
}
