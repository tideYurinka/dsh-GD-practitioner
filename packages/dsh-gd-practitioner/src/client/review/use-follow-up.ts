/**
 * Follow-up state for one stored Drill Attempt: its cold-read detail, the
 * conversation so far, the note editor, and the streamed reply.
 *
 * The hook owns the Remote calls and their lifetime. It never wakes an Agent on
 * its own: opening an attempt only reads, and a question is what resumes the
 * Coach Session in the Host. Leaving the card releases the idle handle.
 */
import { useCallback, useEffect, useRef, useState } from 'react'

import type { AttemptDetail, FollowUpMessage } from '../../shared/contract.js'
import type { GdPracticePort } from '../remote-port.js'

/** How one follow-up stream ended. */
export type FollowUpOutcome =
  | { kind: 'settled' }
  | { kind: 'failed'; message: string }
  /** The view left before the reply settled; the Host keeps the turn running. */
  | { kind: 'aborted' }

/** Everything the follow-up panel renders and the drill drives. */
export interface FollowUpState {
  detail: AttemptDetail | null
  /** The attempt id is no longer in storage. */
  missing: boolean
  /** Why the cold read, note save, or follow-up failed. */
  error: string | null
  /** The stored conversation plus the exchanges sent from this view. */
  messages: readonly FollowUpMessage[]
  savingNote: boolean
  send(question: string, onDelta: (text: string) => void): Promise<FollowUpOutcome>
  saveNote(note: string): Promise<void>
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Track one attempt's follow-up conversation over the `gdPractice` port.
 * @param options - the Host port and the attempt being reviewed, when known.
 * @returns the cold-read detail, the conversation, and its operations.
 */
export function useFollowUp(options: {
  port: GdPracticePort | undefined
  attemptId: string | undefined
}): FollowUpState {
  const { port, attemptId } = options
  const [detail, setDetail] = useState<AttemptDetail | null>(null)
  const [missing, setMissing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [messages, setMessages] = useState<readonly FollowUpMessage[]>([])
  const [savingNote, setSavingNote] = useState(false)
  const inFlight = useRef<AbortController | null>(null)

  // Opening an attempt is a read. The clean-up releases the idle handle when the
  // card changes or the view unmounts; a turn still in flight is released by the
  // Host after it settles.
  useEffect(() => {
    setDetail(null)
    setMissing(false)
    setError(null)
    setMessages([])
    if (port === undefined || attemptId === undefined) return
    let cancelled = false
    void (async () => {
      const result = await port.getAttemptDetail(attemptId)
      if (cancelled) return
      if (!result.ok) {
        setError(result.error.message)
        return
      }
      if (result.value === null) {
        setMissing(true)
        return
      }
      setDetail(result.value)
      setMessages(result.value.followUps)
    })()
    return () => {
      cancelled = true
      inFlight.current?.abort()
      inFlight.current = null
      void port.releaseAttemptHandle(attemptId)
    }
  }, [attemptId, port])

  const send = useCallback(async (
    question: string,
    onDelta: (text: string) => void,
  ): Promise<FollowUpOutcome> => {
    if (port === undefined || attemptId === undefined) return { kind: 'aborted' }
    setError(null)
    setMessages(current => [...current, { role: 'user', text: question }])
    const controller = new AbortController()
    inFlight.current = controller
    let answer = ''
    try {
      for await (const event of port.sendFollowUp(attemptId, question, controller.signal)) {
        if (controller.signal.aborted) return { kind: 'aborted' }
        if (event.kind === 'delta') {
          answer += event.text
          onDelta(event.text)
          continue
        }
        if (event.kind === 'failed') {
          return { kind: 'failed', message: event.message }
        }
        setMessages(current => [...current, { role: 'assistant', text: answer }])
        setDetail(current => current === null ? current : { ...current, attempt: event.attempt })
        return { kind: 'settled' }
      }
      return { kind: 'aborted' }
    } catch (failure) {
      if (controller.signal.aborted) return { kind: 'aborted' }
      // The caller renders this failure in its own phase; the hook error is kept
      // for cold-read and note problems, which have no phase of their own.
      return { kind: 'failed', message: messageOf(failure) }
    } finally {
      if (inFlight.current === controller) inFlight.current = null
    }
  }, [attemptId, port])

  const saveNote = useCallback(async (note: string): Promise<void> => {
    if (port === undefined || attemptId === undefined) return
    setSavingNote(true)
    setError(null)
    const result = await port.updateAttemptNote(attemptId, note)
    setSavingNote(false)
    if (!result.ok) {
      setError(result.error.message)
      return
    }
    setDetail(current => current === null ? current : { ...current, attempt: result.value })
  }, [attemptId, port])

  return { detail, missing, error, messages, savingNote, send, saveNote }
}
