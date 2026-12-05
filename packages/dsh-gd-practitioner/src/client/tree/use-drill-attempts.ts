/**
 * The scenario tree's attempt window: one listing per active deck, then the
 * Host's change stream, so attempts written by another tab (or by a review that
 * settled while the reader was elsewhere) reach this view too.
 *
 * Local drill timing, reveal progress, and microphone capture are not part of
 * this state; they stay inside the tab that owns them.
 */
import { useCallback, useEffect, useRef, useState } from 'react'

import { ATTEMPT_WINDOW_LIMIT, type DrillAttemptSummary } from '../../shared/contract.js'
import type { GdPracticePort } from '../remote-port.js'

/** What the tree consumes. */
export interface DrillAttemptsState {
  attempts: readonly DrillAttemptSummary[]
  /** Re-read the window over the port, e.g. after a deletion. */
  refresh: () => void
}

/**
 * Follow one deck's attempt history.
 * @param port - the `gdPractice` namespace, or `undefined` when it is not mounted.
 * @param deckId - active deck, or `null` before one is chosen.
 * @param onReload - called when the Host re-read the deck from disk.
 * @returns the attempt window and its refresh action.
 */
export function useDrillAttempts(
  port: GdPracticePort | undefined,
  deckId: string | null,
  onReload: () => void,
): DrillAttemptsState {
  const [attempts, setAttempts] = useState<readonly DrillAttemptSummary[]>([])
  const reload = useRef(onReload)
  reload.current = onReload

  const refresh = useCallback(async (): Promise<void> => {
    if (port === undefined || deckId === null) {
      setAttempts([])
      return
    }
    const result = await port.listAttempts(deckId, ATTEMPT_WINDOW_LIMIT)
    if (result.ok) setAttempts(result.value)
  }, [port, deckId])

  useEffect(() => {
    if (port === undefined || deckId === null) {
      setAttempts([])
      return
    }
    void refresh()
    const controller = new AbortController()
    void (async () => {
      try {
        for await (const event of port.followStore(deckId, controller.signal)) {
          if (controller.signal.aborted) return
          if (event.kind === 'attempts') setAttempts(event.attempts)
          else reload.current()
        }
      } catch {
        // A dropped stream only costs live updates; the tree keeps its last window.
      }
    })()
    return () => controller.abort()
  }, [port, deckId, refresh])

  return {
    attempts,
    refresh: () => { void refresh() },
  }
}
