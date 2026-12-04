/**
 * Self-contained accessible confirmation modal: no Host primitive is involved,
 * so the confirmation looks and behaves the same across DSH versions. Focus
 * moves to the safe action, Tab cycles inside the dialog, Escape cancels, and
 * focus returns to whatever opened it.
 */
import { useEffect, useRef } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import styles from './ScenarioDrillView.module.css'

export interface ConfirmDialogProps {
  title: string
  message: string
  confirmLabel: string
  cancelLabel: string
  onConfirm: () => void
  onCancel: () => void
}

export function ConfirmDialog({
  title,
  message,
  confirmLabel,
  cancelLabel,
  onConfirm,
  onCancel,
}: ConfirmDialogProps): ReactNode {
  const cancelRef = useRef<HTMLButtonElement | null>(null)
  const confirmRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : undefined
    cancelRef.current?.focus()
    return () => { previous?.focus() }
  }, [])

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onCancel()
      return
    }
    if (event.key !== 'Tab') return
    // Two controls means the trap is a swap; without it focus would leave the
    // modal and the drill shortcuts behind it would start answering keys.
    event.preventDefault()
    const next = document.activeElement === cancelRef.current ? confirmRef.current : cancelRef.current
    next?.focus()
  }

  return (
    <div className={styles.modalBackdrop}>
      <div
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-labelledby="gd-confirm-title"
        aria-describedby="gd-confirm-message"
        onKeyDown={handleKeyDown}
      >
        <h2 id="gd-confirm-title" className={styles.modalTitle}>{title}</h2>
        <p id="gd-confirm-message" className={styles.modalMessage}>{message}</p>
        <div className={styles.modalActions}>
          <button
            type="button"
            ref={cancelRef}
            className={styles.secondaryButton}
            onClick={onCancel}
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            ref={confirmRef}
            className={styles.dangerButton}
            onClick={onConfirm}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}
