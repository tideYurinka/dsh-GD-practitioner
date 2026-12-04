/**
 * Browser-side Drill Attempt review. The view owns the attempt state on
 * purpose: a Scenario Card switch unmounts the drill workspace, while the
 * Coach Agent turn keeps streaming and must still persist `completed`.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { AttemptStatus, AttemptStreamEvent, SubmitDrillAttempt } from '../attempt/model'
import type { GdPracticeApi } from './api'
import type { DrillSubmission } from './drill'
import { messageOf } from './message'

/** One attempt as the drill workspace renders it. */
export interface AttemptView {
  readonly key: string
  readonly submission: DrillSubmission
  readonly status: AttemptStatus
  readonly attemptId?: string
  /** Review Markdown accumulated so far, with the trailing JSON block hidden. */
  readonly markdown: string
  /** `failureReason` code from the Host, or a client-side call error message. */
  readonly failure?: string
}

export interface AttemptReview {
  viewFor(deckId: string, scenarioId: string): AttemptView | undefined
  submit(submission: DrillSubmission): void
  retry(view: AttemptView): void
  /**
   * Forget the card's current attempt without touching stored history, so a
   * re-drill starts from a clean comprehending cycle instead of resurrecting
   * the finished review. A still-streaming evaluation keeps running in the
   * background; its late frames only patch a view that no longer exists.
   */
  discard(deckId: string, scenarioId: string): void
}

export function attemptKey(deckId: string, scenarioId: string): string {
  return `${deckId}:${scenarioId}`
}

/**
 * Persist submissions, follow each Coach Agent stream, and expose the current
 * attempt per Scenario Card.
 *
 * @param api - Remote data port.
 * @param parentSessionId - outer Session id recorded as attempt provenance.
 * @returns the per-card attempt views plus submit and retry actions.
 */
export function useAttemptReview(api: GdPracticeApi, parentSessionId: string): AttemptReview {
  const [views, setViews] = useState<Record<string, AttemptView>>({})
  const follows = useRef(new Map<string, AbortController>())

  const patch = useCallback((key: string, change: (current: AttemptView) => AttemptView): void => {
    setViews((current) => {
      const existing = current[key]
      if (existing === undefined) return current
      const next = change(existing)
      return next === existing ? current : { ...current, [key]: next }
    })
  }, [])

  const apply = useCallback((key: string, event: AttemptStreamEvent): void => {
    if (event.type === 'markdown') {
      // Frames are cumulative and already carry stripped Markdown.
      patch(key, current => ({ ...current, markdown: event.markdown }))
      return
    }
    patch(key, current => ({
      ...current,
      attemptId: event.attempt.id,
      status: event.attempt.status,
      failure: event.attempt.status === 'failed' ? event.attempt.failureReason : undefined,
      markdown: current.markdown === '' ? event.attempt.evaluation?.rawMarkdown ?? '' : current.markdown,
    }))
  }, [patch])

  const follow = useCallback((key: string, attemptId: string): void => {
    follows.current.get(attemptId)?.abort()
    const controller = new AbortController()
    follows.current.set(attemptId, controller)
    void (async () => {
      try {
        for await (const event of api.followAttemptStream(attemptId, controller.signal)) {
          if (controller.signal.aborted) return
          apply(key, event)
        }
      } catch (error: unknown) {
        if (!controller.signal.aborted) {
          patch(key, current => current.status === 'submitting'
            ? { ...current, status: 'failed', failure: messageOf(error) }
            : current)
        }
      } finally {
        if (follows.current.get(attemptId) === controller) follows.current.delete(attemptId)
        if (!controller.signal.aborted) {
          // `turn/end` is durable by now; the live handle is no longer needed.
          void api.releaseAttemptHandle(attemptId).catch(() => {})
        }
      }
    })()
  }, [api, apply, patch])

  const persist = useCallback(async (key: string, submission: DrillSubmission): Promise<void> => {
    const input: SubmitDrillAttempt = { ...submission, parentSessionId }
    try {
      const attempt = await api.submitDrillAttempt(input)
      patch(key, current => ({ ...current, attemptId: attempt.id, status: attempt.status }))
      follow(key, attempt.id)
    } catch (error: unknown) {
      patch(key, current => ({ ...current, status: 'failed', failure: messageOf(error) }))
    }
  }, [api, follow, parentSessionId, patch])

  const submit = useCallback((submission: DrillSubmission): void => {
    const key = attemptKey(submission.deckId, submission.scenarioId)
    setViews(current => ({
      ...current,
      [key]: { key, submission, status: 'submitting', markdown: '' },
    }))
    void persist(key, submission)
  }, [persist])

  const retry = useCallback((view: AttemptView): void => {
    setViews(current => {
      const existing = current[view.key]
      if (existing === undefined || existing.status !== 'failed') return current
      return { ...current, [view.key]: { ...existing, status: 'submitting', failure: undefined } }
    })
    if (view.attemptId === undefined) {
      void persist(view.key, view.submission)
      return
    }
    const attemptId = view.attemptId
    void (async () => {
      try {
        const attempt = await api.retryDrillAttempt(attemptId)
        patch(view.key, current => ({ ...current, attemptId: attempt.id, status: attempt.status }))
        follow(view.key, attempt.id)
      } catch {
        // A refusal means the Host still owns the attempt (a dropped stream,
        // not a failed evaluation): re-attach instead of stranding the panel.
        follow(view.key, attemptId)
      }
    })()
  }, [api, follow, patch, persist])

  useEffect(() => () => {
    for (const [attemptId, controller] of follows.current) {
      controller.abort()
      // Aborting the stream never aborts the evaluation; this only lets the
      // Host dispose the handle once `turn/end` persisted the result.
      void api.releaseAttemptHandle(attemptId).catch(() => {})
    }
    follows.current.clear()
  }, [api])

  const discard = useCallback((deckId: string, scenarioId: string): void => {
    const key = attemptKey(deckId, scenarioId)
    setViews((current) => {
      if (current[key] === undefined) return current
      const next = { ...current }
      delete next[key]
      return next
    })
  }, [])

  const viewFor = useCallback(
    (deckId: string, scenarioId: string): AttemptView | undefined => views[attemptKey(deckId, scenarioId)],
    [views],
  )

  return { viewFor, submit, retry, discard }
}
