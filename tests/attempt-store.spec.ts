/**
 * Host seam for the attempt listing, deletion, and live deck store stream the
 * Scenario Tree reads: real `storageDomain`, scripted model, real YAML.
 */
import { describe, expect, it, vi } from 'vitest'
import { remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import { DrillAttemptSchema, type StoreEvent, type SubmitDrillAttempt } from '../src/attempt/model'
import { createHost, type HostHarness } from './helpers/host'
import { createWorkspace } from './helpers/workspace'

const signal = new AbortController().signal

function submitting(overrides: Partial<SubmitDrillAttempt> = {}): SubmitDrillAttempt {
  return {
    deckId: 'sample-deck',
    scenarioId: 'sc-01-opening-summary',
    parentSessionId: 'outer-session',
    inputMode: 'text',
    waitTimeMs: 1200,
    speakingTimeMs: 42_000,
    editedTranscript: 'Actually, the trade-off is grid load.',
    interruptedEarly: false,
    latestTurnRevealedText: '',
    ...overrides,
  }
}

interface Follower {
  readonly events: StoreEvent[]
  stop(): void
}

/** Attach one background follower so pushes are observed as frames, not snapshots. */
function follow(h: HostHarness, deckId: string): Follower {
  const controller = new AbortController()
  const events: StoreEvent[] = []
  void (async () => {
    try {
      for await (const event of h.service.followStore(deckId, controller.signal)) events.push(event)
    } catch {
      // An aborted follower is the normal way this loop ends.
    }
  })()
  return {
    events,
    stop: () => { controller.abort() },
  }
}

async function waitForLast(follower: Follower, check: (event: StoreEvent) => void): Promise<void> {
  await vi.waitFor(() => {
    const last = follower.events.at(-1)
    expect(last).toBeDefined()
    check(last as StoreEvent)
  })
}

describe('Drill Attempt store', () => {
  it("lists one deck's attempts newest first within the requested bound", async () => {
    const h = await createHost()
    try {
      const first = await h.service.submitDrillAttempt(submitting(), signal)
      const second = await h.service.submitDrillAttempt(submitting({
        scenarioId: 'sc-02-challenge-assumption',
      }), signal)
      const third = await h.service.submitDrillAttempt(submitting(), signal)

      const list = await h.service.listAttempts({ deckId: 'sample-deck' }, signal)
      expect(list.attempts.map(attempt => attempt.id)).toEqual([third.id, second.id, first.id])
      expect(list.attempts.every(attempt => DrillAttemptSchema.safeParse(attempt).success)).toBe(true)

      const bounded = await h.service.listAttempts({ deckId: 'sample-deck', limit: 2 }, signal)
      expect(bounded.attempts.map(attempt => attempt.id)).toEqual([third.id, second.id])

      expect(await h.service.listAttempts({ deckId: 'other-deck' }, signal)).toEqual({ attempts: [] })
    } finally {
      await h.cleanup()
    }
  })

  it('deletes one record, disposes its live handle, and keeps the other attempts', async () => {
    const workspace = await createWorkspace()
    const first = await createHost({ workspace, keepWorkspace: true })
    let keptId = ''
    let droppedId = ''
    try {
      const kept = await first.service.submitDrillAttempt(submitting({
        scenarioId: 'sc-02-challenge-assumption',
      }), signal)
      const dropped = await first.service.submitDrillAttempt(submitting(), signal)
      keptId = kept.id
      droppedId = dropped.id
      await first.coach.whenPrompted()

      expect(await first.service.deleteDrillAttempt(dropped.id, signal)).toBe(true)
      expect(first.coach.disposed).toHaveLength(1)
      expect((await first.service.listAttempts({ deckId: 'sample-deck' }, signal)).attempts.map(attempt => attempt.id))
        .toEqual([kept.id])

      const again = await first.service.deleteDrillAttempt(dropped.id, signal).catch((error: unknown) => error)
      expect(remoteErrorOf(again)).toMatchObject({
        code: 'gd-practice/attempt-not-found',
        details: { attemptId: dropped.id },
      })
      const streamed = await (async () => {
        for await (const event of first.service.followAttemptStream(dropped.id, signal)) return event
        return undefined
      })().catch((error: unknown) => error)
      expect(remoteErrorOf(streamed)).toMatchObject({ code: 'gd-practice/attempt-not-found' })
    } finally {
      await first.cleanup()
    }

    // The deletion is durable: a Host that reopens the same medium no longer sees it.
    const second = await createHost({ workspace })
    try {
      expect((await second.service.listAttempts({ deckId: 'sample-deck' }, signal)).attempts.map(attempt => attempt.id))
        .toEqual([keptId])
      expect((await second.service.listAttempts({ deckId: 'sample-deck' }, signal)).attempts.some(a => a.id === droppedId))
        .toBe(false)
    } finally {
      await second.cleanup()
    }
  })

  it('pushes a deck-scoped snapshot to every follower on completion, deletion, and reload', async () => {
    const h = await createHost()
    const one = follow(h, 'sample-deck')
    const two = follow(h, 'sample-deck')
    const other = follow(h, 'other-deck')
    try {
      await waitForLast(one, event => { expect(event).toEqual({ type: 'attempts', attempts: [] }) })
      await waitForLast(two, event => { expect(event).toEqual({ type: 'attempts', attempts: [] }) })

      const attempt = await h.service.submitDrillAttempt(submitting(), signal)
      await h.coach.whenPrompted()
      for (const follower of [one, two]) {
        await waitForLast(follower, event => {
          expect(event.type).toBe('attempts')
          expect(event.type === 'attempts' ? event.attempts.map(candidate => candidate.id) : []).toEqual([attempt.id])
        })
      }

      h.coach.chunks('## Overall\n\nGood.')
      h.coach.finish()
      for (const follower of [one, two]) {
        await waitForLast(follower, event => {
          expect(event.type).toBe('attempts')
          expect(event.type === 'attempts' ? event.attempts[0]?.status : undefined).toBe('completed')
        })
      }

      await h.service.deleteDrillAttempt(attempt.id, signal)
      for (const follower of [one, two]) {
        await waitForLast(follower, event => { expect(event).toEqual({ type: 'attempts', attempts: [] }) })
      }

      await h.service.reloadDecks(signal)
      for (const follower of [one, two]) {
        await waitForLast(follower, event => { expect(event).toEqual({ type: 'decks-reloaded' }) })
      }

      // A follower scoped to another deck is told that something changed, but
      // its own page stays empty: snapshots never leak across decks.
      expect(other.events.some(event => event.type === 'decks-reloaded')).toBe(true)
      expect(other.events
        .filter((event): event is Extract<StoreEvent, { type: 'attempts' }> => event.type === 'attempts')
        .every(event => event.attempts.length === 0)).toBe(true)
    } finally {
      one.stop()
      two.stop()
      other.stop()
      await h.cleanup()
    }
  })

  it('closes a live follower with a terminal deleted frame when the record is removed', async () => {
    const h = await createHost()
    const follower = follow(h, 'sample-deck')
    const attemptFrames: Array<{ status: string; failureReason?: string }> = []
    const controller = new AbortController()
    let streamed: Promise<void> = Promise.resolve()
    try {
      const attempt = await h.service.submitDrillAttempt(submitting(), signal)
      await h.coach.whenPrompted()

      streamed = (async () => {
        try {
          for await (const event of h.service.followAttemptStream(attempt.id, controller.signal)) {
            if (event.type === 'attempt') attemptFrames.push(event.attempt)
          }
        } catch {
          // Removal ends the subscription; nothing else may be thrown here.
        }
      })()
      await new Promise(resolve => { setTimeout(resolve, 0) })

      expect(await h.service.deleteDrillAttempt(attempt.id, signal)).toBe(true)
      await streamed

      expect(attemptFrames.at(-1)).toMatchObject({ status: 'failed', failureReason: 'deleted' })
      expect(h.coach.disposed).toHaveLength(1)
      await waitForLast(follower, event => { expect(event).toEqual({ type: 'attempts', attempts: [] }) })
    } finally {
      controller.abort()
      follower.stop()
      await h.cleanup()
    }
  })

  it('pushes any later record change, such as a review note, to followers', async () => {
    const h = await createHost()
    const follower = follow(h, 'sample-deck')
    try {
      const attempt = await h.service.submitDrillAttempt(submitting(), signal)
      await waitForLast(follower, event => {
        expect(event.type === 'attempts' ? event.attempts[0]?.userNote : undefined).toBeUndefined()
      })

      // Review notes are written through the same table by whichever face owns
      // them (a later ticket's note call or an outer host Agent); the store
      // stream needs no extra wiring to publish the result.
      const domain = h.ctx.storageDomain.get('gd_practitioner')
      if (domain === undefined) throw new Error('attempt domain is not open')
      await domain.table('attempts').put(attempt.id, { ...attempt, userNote: 'reuse "grid capacity"' })

      await waitForLast(follower, event => {
        expect(event.type === 'attempts' ? event.attempts[0]?.userNote : undefined).toBe('reuse "grid capacity"')
      })
    } finally {
      follower.stop()
      await h.cleanup()
    }
  })

  it('recovers stale submissions into the store snapshot a follower receives', async () => {
    const workspace = await createWorkspace()
    const first = await createHost({ workspace, keepWorkspace: true })
    let staleId = ''
    try {
      const stale = await first.service.submitDrillAttempt(submitting(), signal)
      staleId = stale.id
      await first.coach.whenPrompted()
    } finally {
      await first.cleanup()
    }

    const second = await createHost({ workspace })
    const follower = follow(second, 'sample-deck')
    try {
      await waitForLast(follower, event => {
        expect(event.type).toBe('attempts')
        expect(event.type === 'attempts' ? event.attempts.map(attempt => attempt.id) : []).toEqual([staleId])
        expect(event.type === 'attempts' ? event.attempts[0]?.status : undefined).toBe('failed')
      })
    } finally {
      follower.stop()
      await second.cleanup()
    }
  })
})
