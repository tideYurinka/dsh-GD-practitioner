/**
 * The Coach review panel: the streaming markdown of the current attempt, or the
 * failure state that offers one-click retry without re-answering the turn.
 */
import type { DrillTranslate } from '../remote-port.js'
import styles from './AttemptReview.module.css'
import type { AttemptReview } from './use-attempt-reviews.js'

/** Props of the review panel. */
export interface AttemptReviewPanelProps {
  review: AttemptReview | undefined
  t: DrillTranslate
  onRetry?: (() => void) | undefined
}

/**
 * Render one attempt's review.
 * @param props - the review state, the translate seat, and the retry handler.
 */
export function AttemptReviewPanel({ review, t, onRetry }: AttemptReviewPanelProps) {
  if (review === undefined || review.status === 'submitting') {
    return (
      <section className={styles.panel} data-testid="gd-review" data-status="submitting">
        <h3 className={styles.title}>{t('review.title')}</h3>
        <p className={styles.status} role="status">{t('review.streaming')}</p>
        {review === undefined || review.markdown === ''
          ? null
          : <p className={styles.markdown} data-testid="gd-review-text">{review.markdown}</p>}
      </section>
    )
  }

  if (review.status === 'failed') {
    return (
      <section className={styles.panel} data-testid="gd-review-failed">
        <h3 className={styles.title}>{t('review.failed')}</h3>
        <p className={styles.status}>{t('review.saved')}</p>
        {review.failureReason === undefined
          ? null
          : <p className={styles.failure}>{t('review.failureReason', { message: review.failureReason })}</p>}
        <button type="button" className={styles.retry} data-testid="gd-retry" onClick={onRetry}>
          {t('review.retry')}
        </button>
      </section>
    )
  }

  return (
    <section className={styles.panel} data-testid="gd-review" data-status="completed">
      <h3 className={styles.title}>{t('review.title')}</h3>
      {review.markdown === ''
        ? <p className={styles.status}>{t('review.empty')}</p>
        : <p className={styles.markdown} data-testid="gd-review-text">{review.markdown}</p>}
    </section>
  )
}
