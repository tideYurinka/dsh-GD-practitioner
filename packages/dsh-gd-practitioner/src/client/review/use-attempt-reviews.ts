/**
 * Review state for submitted Drill Attempts, keyed by deck and scenario.
 *
 * It lives above the drill workspace, so switching Scenario Cards while the
 * Coach Agent is still writing only drops the visible panel: the Host keeps
 * evaluating, and the entry stays tracked while this view is mounted.
 */
import { useCallback, useEffect, useRef, useState } from 'react'

import type { DrillAttemptStatus, DrillSubmissionInput } from '../../shared/contract.js'
import { messageOf } from '../../shared/error-text.js'
import type { GdPracticePort } from '../remote-port.js'

/** What the review panel shows for one scenario. */
export interface AttemptReview {
  /** Persisted attempt identity, once the Host has stored it. */
  attemptId?: string
  status: DrillAttemptStatus
  /** Stripped coach markdown accumulated so far. */
  markdown: string
  /** Why the review failed, when it did. */
  failureReason?: string
}

/**
 * Review key of one Scenario Card: deck ids are unique, but scenario ids only
 * need to be unique inside their deck.
 */
export function attemptReviewKey(deckId: string, scenarioId: string): string {
  return `${deckId}/${scenarioId}`
}

/** One finished turn kept client-side until the Host has accepted it. */
interface SubmittedTurn {
  deckId: string
  submission: DrillSubmissionInput
  parentSessionId: string | undefined
}

/** Review state per Scenario Card plus the operations that drive it. */
export interface AttemptReviews {
  byScenario: ReadonlyMap<string, AttemptReview>
  submit(deckId: string, submission: DrillSubmissionInput, parentSessionId: string | undefined): void
  retry(reviewKey: string, sessionId?: string): void
  /** Forget the visible review so a re-drill appends a brand-new attempt. */
  reset(reviewKey: string): void
}

/**
 * Track one review per scenario over the `gdPractice` port.
 * @param port - the Host namespace, or `undefined` when it is not mounted.
 * @returns the reviews plus submit and retry.
 */
export function useAttemptReviews(port: GdPracticePort | undefined): AttemptReviews {
  const [byScenario, setByScenario] = useState<ReadonlyMap<string, AttemptReview>>(() => new Map())
  const reviews = useRef(new Map<string, AttemptReview>())
  const subscriptions = useRef(new Map<string, AbortController>())
  const submitted = useRef(new Map<string, SubmittedTurn>())

  const update = useCallback((reviewKey: string, patch: Partial<AttemptReview>): void => {
    const current = reviews.current.get(reviewKey) ?? { status: 'submitting', markdown: '' }
    const next = new Map(reviews.current)
    next.set(reviewKey, { ...current, ...patch })
    reviews.current = next
    setByScenario(next)
  }, [])

  /** Replace any subscription this card already had. */
  const subscribe = useCallback((reviewKey: string): AbortController => {
    subscriptions.current.get(reviewKey)?.abort()
    const controller = new AbortController()
    subscriptions.current.set(reviewKey, controller)
    return controller
  }, [])

  /** Render one attempt stream into the panel until it settles or is cancelled. */
  const follow = useCallback(async (reviewKey: string, attemptId: string, signal: AbortSignal): Promise<void> => {
    if (port === undefined) return
    try {
      for await (const event of port.followAttemptStream(attemptId, signal)) {
        if (signal.aborted) return
        if (event.kind === 'review') {
          update(reviewKey, { status: event.status, markdown: event.markdown })
          continue
        }
        update(reviewKey, {
          status: event.attempt.status,
          markdown: event.attempt.evaluation?.rawMarkdown ?? '',
          ...event.attempt.failureReason === undefined ? {} : { failureReason: event.attempt.failureReason },
        })
      }
    } catch (error) {
      if (signal.aborted) return
      update(reviewKey, { status: 'failed', failureReason: messageOf(error) })
    }
  }, [port, update])

  /** Send one answered turn to the Host and follow the review it starts. */
  const send = useCallback((reviewKey: string, turn: SubmittedTurn): void => {
    if (port === undefined) return
    submitted.current.set(reviewKey, turn)
    const controller = subscribe(reviewKey)
    // A fresh answer never inherits the identity of the attempt it replaced.
    update(reviewKey, { attemptId: undefined, status: 'submitting', markdown: '', failureReason: undefined })
    void (async () => {
      const created = await port.submitDrillAttempt(turn.deckId, turn.submission, turn.parentSessionId)
      if (controller.signal.aborted) return
      if (!created.ok) {
        update(reviewKey, { status: 'failed', failureReason: created.error.message })
        return
      }
      update(reviewKey, { attemptId: created.value.id })
      await follow(reviewKey, created.value.id, controller.signal)
    })()
  }, [follow, port, subscribe, update])

  const submit = useCallback((deckId: string, submission: DrillSubmissionInput, parentSessionId: string | undefined): void => {
    send(attemptReviewKey(deckId, submission.scenarioId), { deckId, submission, parentSessionId })
  }, [send])

  const retry = useCallback((reviewKey: string, sessionId?: string): void => {
    if (port === undefined) return
    const attemptId = reviews.current.get(reviewKey)?.attemptId
    const turn = submitted.current.get(reviewKey)
    // Nothing reached the Host: the kept answer itself is what needs sending.
    if (attemptId === undefined) {
      if (turn !== undefined) send(reviewKey, turn)
      return
    }
    const controller = subscribe(reviewKey)
    update(reviewKey, { status: 'submitting', markdown: '', failureReason: undefined })
    void (async () => {
      const retried = await port.retryDrillAttempt(attemptId, sessionId)
      if (controller.signal.aborted) return
      if (!retried.ok) {
        update(reviewKey, { status: 'failed', failureReason: retried.error.message })
        return
      }
      update(reviewKey, { attemptId: retried.value.id })
      await follow(reviewKey, retried.value.id, controller.signal)
    })()
  }, [follow, port, send, subscribe, update])

  /**
   * Drop one card's visible review. The stored attempt and its Coach Session
   * stay untouched: a re-drill is a new attempt, not an edit of the old one.
   */
  const reset = useCallback((reviewKey: string): void => {
    subscriptions.current.get(reviewKey)?.abort()
    subscriptions.current.delete(reviewKey)
    submitted.current.delete(reviewKey)
    const next = new Map(reviews.current)
    next.delete(reviewKey)
    reviews.current = next
    setByScenario(next)
  }, [])

  // Unmounting this view ends its subscriptions; the Host keeps evaluating.
  useEffect(() => {
    const live = subscriptions.current
    return () => {
      for (const controller of live.values()) controller.abort()
      live.clear()
    }
  }, [])

  return { byScenario, submit, retry, reset }
}
