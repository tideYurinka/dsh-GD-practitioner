/**
 * Live Drill Attempt history for the selected deck. The `followStore` stream
 * opens with the deck's complete history and then pushes it again on every
 * change, so it is both the cold read and the live feed: a second read could
 * only race it back to older data.
 */
import { useCallback, useEffect, useState } from 'react'
import type { DrillAttempt } from '../attempt/model'
import type { GdPracticeApi } from './api'
import { messageOf } from './message'

/** Attempt history plus the deck-revision hint the store stream carries. */
export interface AttemptStore {
  attempts: readonly DrillAttempt[]
  /** Increments when any tab reloaded the decks root. */
  decksRevision: number
  error?: string
  remove(attemptId: string): Promise<void>
}

export function useAttemptStore(api: GdPracticeApi, deckId: string | undefined): AttemptStore {
  const [attempts, setAttempts] = useState<readonly DrillAttempt[]>([])
  const [decksRevision, setDecksRevision] = useState(0)
  const [error, setError] = useState<string | undefined>()

  useEffect(() => {
    setAttempts([])
    setError(undefined)
    if (deckId === undefined) return
    let live = true
    const controller = new AbortController()
    void (async () => {
      try {
        for await (const event of api.followStore(deckId, controller.signal)) {
          if (!live || controller.signal.aborted) return
          if (event.type === 'decks-reloaded') setDecksRevision(revision => revision + 1)
          else setAttempts(event.attempts)
        }
      } catch (failure: unknown) {
        if (live && !controller.signal.aborted) setError(messageOf(failure))
      }
    })()
    return () => {
      live = false
      controller.abort()
    }
  }, [api, deckId])

  const remove = useCallback(async (attemptId: string): Promise<void> => {
    try {
      await api.deleteDrillAttempt(attemptId)
    } catch (failure: unknown) {
      setError(messageOf(failure))
    }
  }, [api])

  return {
    attempts,
    decksRevision,
    ...error === undefined ? {} : { error },
    remove,
  }
}
