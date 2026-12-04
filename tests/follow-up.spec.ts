/**
 * Host seam for the post-evaluation loop: cold playback of a historical Drill
 * Attempt, lazily resumed follow-up turns, and the personal review note.
 */
import { describe, expect, it, vi } from 'vitest'
import { remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import type { FollowUpStreamEvent, SubmitDrillAttempt } from '../src/attempt/model'
import { createHost, outerAgent, type HostHarness } from './helpers/host'

const signal = new AbortController().signal

const SUBMISSION: SubmitDrillAttempt = {
  deckId: 'sample-deck',
  scenarioId: 'sc-01-opening-summary',
  parentSessionId: 'outer-session',
  inputMode: 'text',
  waitTimeMs: 1234,
  speakingTimeMs: 56789,
  editedTranscript: 'Actually, the trade-off is grid load.',
  interruptedEarly: false,
  latestTurnRevealedText: '',
}

const REVIEW = [
  '## Overall',
  '',
  'The response is 3/6: the trade-off is named but the metric is missing.',
  '',
  '## Upgrades',
  '',
  '- "the trade off is grid load" → "the real constraint is depot grid capacity"',
  '',
  '## Polished spoken version',
  '',
  'The trade-off is real, and the deciding metric is depot grid capacity.',
].join('\n')

const EVALUATION_JSON = JSON.stringify({
  overallSummary: 'Names the trade-off but not the metric.',
  dimensions: [
    { key: 'task_response', label: 'Task response', score: 3, comment: 'Add the priority metric.' },
  ],
  actionableTips: ['Ask for the priority metric explicitly.'],
})

async function completed(h: HostHarness): Promise<string> {
  const attempt = await h.service.submitDrillAttempt(SUBMISSION, signal)
  await h.coach.whenPrompted()
  h.coach.chunks(`${REVIEW}\n\n\`\`\`json\n${EVALUATION_JSON}\n\`\`\``)
  h.coach.finish()
  await vi.waitFor(async () => {
    const detail = await h.service.getAttemptDetail(attempt.id, signal)
    expect(detail.attempt.status).toBe('completed')
  })
  return attempt.id
}

describe('Drill Attempt cold playback', () => {
  it('reads the stored evaluation and Session follow-up history without resuming the Coach', async () => {
    const h = await createHost()
    try {
      const attemptId = await completed(h)
      const { attempt } = await h.service.getAttemptDetail(attemptId, signal)
      h.coach.sessions.seedFollowUp(
        attempt.sessionId,
        'Which metric should anchor the comparison?',
        'Anchor it on depot grid capacity, because that is the binding constraint.',
      )

      const detail = await h.service.getAttemptDetail(attemptId, signal)
      expect(detail.attempt.status).toBe('completed')
      expect(detail.attempt.evaluation?.rawMarkdown).toBe(REVIEW)
      expect(detail.attempt.scenarioSnapshot.title).toBe('Opening summary on bus fleet turnaround bottlenecks')
      expect(detail.attempt.editedTranscript).toBe('Actually, the trade-off is grid load.')
      expect(detail.attempt.waitTimeMs).toBe(1234)
      expect(detail.attempt.speakingTimeMs).toBe(56789)
      expect(detail.followUps).toEqual([
        { role: 'user', text: 'Which metric should anchor the comparison?' },
        {
          role: 'assistant',
          text: 'Anchor it on depot grid capacity, because that is the binding constraint.',
        },
      ])
      // Cold read: the Turn 1 review is not part of the follow-up history, and
      // nothing was woken to render it.
      expect(detail.followUps).toHaveLength(2)
      expect(h.coach.resumes).toHaveLength(0)
      expect(h.coach.creates).toHaveLength(1)
      expect(h.coach.prompts).toHaveLength(1)
    } finally {
      await h.cleanup()
    }
  })

  it('returns the attempt with an empty history when its Session log is gone', async () => {
    const h = await createHost()
    try {
      const attempt = await h.service.submitDrillAttempt(SUBMISSION, signal)
      await h.coach.whenPrompted()
      h.coach.chunks(REVIEW)
      h.coach.finish()

      const detail = await h.service.getAttemptDetail(attempt.id, signal)
      expect(detail.attempt.id).toBe(attempt.id)
      expect(detail.followUps).toEqual([])
      expect(h.coach.resumes).toHaveLength(0)
    } finally {
      await h.cleanup()
    }
  })

  it('rejects cold reads of unknown attempts', async () => {
    const h = await createHost()
    try {
      const failure = await h.service.getAttemptDetail('missing-attempt', signal).catch((error: unknown) => error)
      expect(remoteErrorOf(failure)).toMatchObject({
        code: 'gd-practice/attempt-not-found',
        details: { attemptId: 'missing-attempt' },
      })
    } finally {
      await h.cleanup()
    }
  })
})

/** Read the first frame of a follow-up stream, or the rejection it starts with. */
async function firstFrame(
  stream: AsyncIterable<FollowUpStreamEvent>,
): Promise<FollowUpStreamEvent | unknown> {
  const iterator = stream[Symbol.asyncIterator]()
  try {
    return (await iterator.next()).value
  } catch (error: unknown) {
    return error
  }
}

/** Drain one follow-up stream into its frames. */
async function frames(
  h: HostHarness,
  attemptId: string,
  text: string,
): Promise<FollowUpStreamEvent[]> {
  const collected: FollowUpStreamEvent[] = []
  for await (const event of h.service.sendFollowUp(attemptId, text, signal)) collected.push(event)
  return collected
}

describe('Lazily resumed follow-up coaching', () => {
  it('resumes the attempt Session on demand and streams a short spoken answer', async () => {
    const h = await createHost()
    try {
      const attemptId = await completed(h)
      const before = await h.service.getAttemptDetail(attemptId, signal)
      expect(h.coach.resumes).toHaveLength(0)
      // Keep the activity timestamp unambiguous: `lastActiveAt` has 1ms resolution.
      await new Promise(resolve => { setTimeout(resolve, 2) })

      const stream = frames(h, attemptId, 'Which metric should anchor the comparison?')
      const prompt = await h.coach.whenPrompted()
      expect(prompt).toBe('Which metric should anchor the comparison?')

      expect(h.coach.resumes).toHaveLength(1)
      expect(h.coach.resumes[0]?.resumeSessionId).toBe(before.attempt.sessionId)

      h.coach.chunks('Anchor it on ')
      h.coach.chunks('depot grid capacity.')
      h.coach.finish()
      const collected = await stream

      expect(collected.filter(event => event.type === 'delta').map(event => event.type === 'delta'
        ? event.text
        : '')).toEqual(['Anchor it on ', 'depot grid capacity.'])
      const terminal = collected.at(-1)
      expect(terminal?.type).toBe('attempt')
      const updated = terminal?.type === 'attempt' ? terminal.attempt : undefined
      expect(updated?.status).toBe('completed')
      expect(updated?.followUpCount).toBe(1)
      expect(updated?.lastActiveAt).not.toBe(before.attempt.lastActiveAt)
      // The official Turn 1 score is never rewritten by a follow-up turn.
      expect(updated?.evaluation).toEqual(before.attempt.evaluation)
    } finally {
      await h.cleanup()
    }
  })

  it('reuses the live handle for a second follow-up and ignores trailing JSON', async () => {
    const h = await createHost()
    try {
      const attemptId = await completed(h)
      const before = await h.service.getAttemptDetail(attemptId, signal)

      const first = frames(h, attemptId, 'First question.')
      await h.coach.whenPrompted()
      h.coach.chunks('First answer.')
      h.coach.finish()
      await first

      const second = frames(h, attemptId, 'Second question.')
      await h.coach.whenPrompted()
      h.coach.chunks('Second answer with trailing JSON.\n\n```json\n{"overallSummary":"rescored"}\n```')
      h.coach.finish()
      const collected = await second

      expect(h.coach.resumes).toHaveLength(1)
      const terminal = collected.at(-1)
      const updated = terminal?.type === 'attempt' ? terminal.attempt : undefined
      expect(updated?.followUpCount).toBe(2)
      expect(updated?.evaluation).toEqual(before.attempt.evaluation)
      expect(updated?.evaluation?.rawMarkdown).toBe(REVIEW)
    } finally {
      await h.cleanup()
    }
  })

  it('rejects a concurrent follow-up on the same attempt', async () => {
    const h = await createHost()
    try {
      const attemptId = await completed(h)
      const first = frames(h, attemptId, 'First question.')
      await h.coach.whenPrompted()

      const busy = await firstFrame(h.service.sendFollowUp(attemptId, 'Interrupting question.', signal))
      expect(remoteErrorOf(busy)).toMatchObject({
        code: 'gd-practice/attempt-busy',
        details: { attemptId },
      })

      h.coach.chunks('First answer.')
      h.coach.finish()
      await first
    } finally {
      await h.cleanup()
    }
  })

  it('rejects follow-ups to unknown attempts and empty questions', async () => {
    const h = await createHost()
    try {
      const attemptId = await completed(h)

      const missing = await firstFrame(h.service.sendFollowUp('missing-attempt', 'Hello?', signal))
      expect(remoteErrorOf(missing)).toMatchObject({
        code: 'gd-practice/attempt-not-found',
        details: { attemptId: 'missing-attempt' },
      })

      const empty = await firstFrame(h.service.sendFollowUp(attemptId, '   ', signal))
      expect(remoteErrorOf(empty)).toMatchObject({ code: 'gd-practice/follow-up-empty' })
      expect(h.coach.resumes).toHaveLength(0)
    } finally {
      await h.cleanup()
    }
  })

  it('disposes the idle follow-up handle on release and defers disposal mid-turn', async () => {
    const h = await createHost()
    try {
      const attemptId = await completed(h)
      // The Turn 1 handle is always disposed once its evaluation is durable.
      await vi.waitFor(() => { expect(h.coach.disposed).toHaveLength(1) })
      const baseline = h.coach.disposed.length

      const stream = frames(h, attemptId, 'A question.')
      await h.coach.whenPrompted()
      expect(await h.service.releaseAttemptHandle(attemptId, signal)).toBe(false)
      expect(h.coach.disposed).toHaveLength(baseline)

      h.coach.chunks('An answer.')
      h.coach.finish()
      await stream
      await vi.waitFor(() => { expect(h.coach.disposed).toHaveLength(baseline + 1) })

      // A second question resumes again because the idle handle was disposed.
      const again = frames(h, attemptId, 'Another question.')
      await h.coach.whenPrompted()
      expect(h.coach.resumes).toHaveLength(2)
      expect(await h.service.releaseAttemptHandle(attemptId, signal)).toBe(false)
      h.coach.chunks('Another answer.')
      h.coach.finish()
      await again
      await vi.waitFor(() => { expect(h.coach.disposed).toHaveLength(baseline + 2) })
    } finally {
      await h.cleanup()
    }
  })
})

describe('Re-drilling a scenario', () => {
  it('appends a brand-new attempt with its own Session and keeps the earlier one intact', async () => {
    const h = await createHost()
    try {
      const firstId = await completed(h)
      const first = (await h.service.getAttemptDetail(firstId, signal)).attempt

      const second = await h.service.submitDrillAttempt(SUBMISSION, signal)
      await h.coach.whenPrompted()
      h.coach.chunks(REVIEW)
      h.coach.finish()
      await vi.waitFor(async () => {
        expect((await h.service.getAttemptDetail(second.id, signal)).attempt.status).toBe('completed')
      })

      expect(second.id).not.toBe(first.id)
      expect(second.sessionId).not.toBe(first.sessionId)
      expect(second.deckId).toBe(first.deckId)
      expect(second.scenarioId).toBe(first.scenarioId)

      // History is append-only: the first attempt still reads exactly as it did.
      const reread = (await h.service.getAttemptDetail(firstId, signal)).attempt
      expect(reread).toEqual(first)
    } finally {
      await h.cleanup()
    }
  })
})

describe('Personal review notes', () => {
  it('persists and clears a note in the storage domain', async () => {
    const h = await createHost()
    try {
      const attemptId = await completed(h)
      const noted = await h.service.updateAttemptNote(attemptId, 'Reuse: "the binding constraint is…"', signal)
      expect(noted.userNote).toBe('Reuse: "the binding constraint is…"')
      expect((await h.service.getAttemptDetail(attemptId, signal)).attempt.userNote)
        .toBe('Reuse: "the binding constraint is…"')

      const cleared = await h.service.updateAttemptNote(attemptId, '', signal)
      expect(cleared.userNote).toBeUndefined()
      expect((await h.service.getAttemptDetail(attemptId, signal)).attempt.userNote).toBeUndefined()
    } finally {
      await h.cleanup()
    }
  })

  it('rejects notes past 4000 characters and writes to unknown attempts', async () => {
    const h = await createHost()
    try {
      const attemptId = await completed(h)
      const tooLong = await h.service.updateAttemptNote(attemptId, 'x'.repeat(4001), signal)
        .catch((error: unknown) => error)
      expect(remoteErrorOf(tooLong)).toMatchObject({ code: 'gd-practice/note-too-long' })

      const accepted = await h.service.updateAttemptNote(attemptId, 'x'.repeat(4000), signal)
      expect(accepted.userNote).toHaveLength(4000)

      const missing = await h.service.updateAttemptNote('missing-attempt', 'note', signal)
        .catch((error: unknown) => error)
      expect(remoteErrorOf(missing)).toMatchObject({
        code: 'gd-practice/attempt-not-found',
        details: { attemptId: 'missing-attempt' },
      })
    } finally {
      await h.cleanup()
    }
  })

  it('restricts a Coach Agent to its own attempt while outer Agents stay unrestricted', async () => {
    const h = await createHost()
    try {
      const first = await h.service.submitDrillAttempt(SUBMISSION, signal)
      await h.coach.whenPrompted()
      h.coach.chunks(REVIEW)
      h.coach.finish()
      const other = await h.service.submitDrillAttempt(
        { ...SUBMISSION, scenarioId: 'sc-02-challenge-assumption' },
        signal,
      )
      await h.coach.whenPrompted()
      h.coach.chunks(REVIEW)
      h.coach.finish()

      const coachOfFirst = h.coach.agents[0]
      if (coachOfFirst === undefined) throw new Error('the first Coach Agent was not created')
      const own = await h.ctx.agents.withInitiator(
        coachOfFirst,
        () => h.service.updateAttemptNote(first.id, 'own note', signal),
      )
      expect(own.userNote).toBe('own note')

      const foreign = await h.ctx.agents.withInitiator(
        coachOfFirst,
        () => h.service.updateAttemptNote(other.id, 'foreign note', signal).catch((error: unknown) => error),
      )
      expect(remoteErrorOf(foreign)).toMatchObject({
        code: 'gd-practice/note-forbidden',
        details: { attemptId: other.id },
      })

      // An outer host Agent (not a Coach of any attempt) may annotate freely.
      const outer = outerAgent({ id: 'another-host-session' })
      const annotated = await h.ctx.agents.withInitiator(
        outer,
        () => h.service.updateAttemptNote(other.id, 'outer note', signal),
      )
      expect(annotated.userNote).toBe('outer note')
    } finally {
      await h.cleanup()
    }
  })
})
