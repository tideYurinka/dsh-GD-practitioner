/**
 * Host seam for Drill Attempt persistence, the isolated Coach Agent, and the
 * streaming bridge: real YAML, real Zod, real `storageDomain`, scripted model.
 */
import { describe, expect, it, vi } from 'vitest'
import { remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import {
  ATTEMPT_LIST_LIMIT,
  DrillAttemptSchema,
  type AttemptStreamEvent,
  type DrillAttempt,
  type StoreEvent,
  type SubmitDrillAttempt,
} from '../src/attempt/model'
import { HOST_RESTARTED } from '../src/host/attempt-store'
import { COACH_ERROR } from '../src/host/service'
import { createHost, outerAgent, PROBE_TOOL_NAME, type HostHarness } from './helpers/host'
import { createWorkspace } from './helpers/workspace'

const signal = new AbortController().signal

const SUBMISSION: SubmitDrillAttempt = {
  deckId: 'sample-deck',
  scenarioId: 'sc-01-opening-summary',
  parentSessionId: 'outer-session',
  inputMode: 'text',
  comprehensionTimeMs: 3210,
  waitTimeMs: 1234,
  speakingTimeMs: 56789,
  rawTranscript: 'Actually the trade off is grid load.',
  editedTranscript: 'Actually, the trade-off is grid load.',
  interruptedEarly: false,
  latestTurnRevealedText: '',
}

const VALID_REVIEW = [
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

const VALID_JSON_BODY = JSON.stringify({
  overallSummary: 'Names the trade-off but not the metric.',
  dimensions: [
    { key: 'task_response', label: 'Task response', score: 3, comment: 'Add the priority metric.' },
  ],
  actionableTips: ['Ask for the priority metric explicitly.'],
})

const VALID_JSON = ['```json', VALID_JSON_BODY, '```'].join('\n')

function submitting(overrides: Partial<SubmitDrillAttempt> = {}): SubmitDrillAttempt {
  return { ...SUBMISSION, ...overrides }
}

async function host(options: Parameters<typeof createHost>[0] = {}): Promise<HostHarness> {
  return createHost(options)
}

/** Read one attempt through the streaming seam without waiting for live deltas. */
async function snapshot(h: HostHarness, attemptId: string): Promise<DrillAttempt> {
  for await (const event of h.service.followAttemptStream(attemptId, signal)) {
    if (event.type === 'attempt') return event.attempt
  }
  throw new Error(`no attempt snapshot was published for "${attemptId}"`)
}

describe('Drill Attempt persistence and Coach Agent lifecycle', () => {
  it('persists a submitting attempt and starts one isolated subagent-origin Coach Session', async () => {
    const h = await host()
    try {
      const attempt = await h.service.submitDrillAttempt(submitting(), signal)
      expect(DrillAttemptSchema.safeParse(attempt).success).toBe(true)
      expect(attempt.status).toBe('submitting')
      expect(attempt.scenarioSnapshot).toEqual({
        title: 'Opening summary on bus fleet turnaround bottlenecks',
        stage: 'stage1',
        latestTurnSpeaker: 'Host / Prompt',
        latestTurnText: expect.stringContaining('main operational trade-off'),
        latestTurnRevealedText: expect.stringContaining('main operational trade-off'),
        interruptedEarly: false,
      })
      expect(attempt.waitTimeMs).toBe(1234)
      expect(attempt.speakingTimeMs).toBe(56789)
      expect(attempt.comprehensionTimeMs).toBe(3210)
      expect(attempt.inputMode).toBe('text')
      expect(attempt.followUpCount).toBe(0)

      await h.coach.whenPrompted()
      expect(h.coach.creates).toHaveLength(1)
      const create = h.coach.creates[0]
      expect(create?.meta?.origin).toBe('subagent')
      expect(create?.meta?.parentSession).toBe('outer-session')
      expect(create?.sessionId).toBe(attempt.sessionId)

      // The prompt is delivered to the dedicated Session, never the outer one.
      expect(h.coach.prompts).toHaveLength(1)
      expect(h.coach.prompts[0]).not.toContain('waitTimeMs')
      expect(h.coach.prompts[0]).not.toContain('1234')
      expect(h.coach.prompts[0]).not.toContain('56789')
      expect(h.coach.prompts[0]).not.toContain('3210')

      // The persisted record is readable again through the streaming seam.
      expect(await snapshot(h, attempt.id)).toMatchObject({
        id: attempt.id,
        status: 'submitting',
        editedTranscript: 'Actually, the trade-off is grid load.',
      })
    } finally {
      await h.cleanup()
    }
  })

  it('assembles the Coach system prompt, suppresses runtime context, and restricts tools', async () => {
    const h = await host()
    try {
      await h.service.submitDrillAttempt(submitting(), signal)
      await h.coach.whenPrompted()

      expect(h.coach.sections).toHaveLength(1)
      expect(h.coach.sections[0]).toMatchObject({ complete: true })
      expect(h.coach.sections[0]?.text).toContain('Never mention or infer response latency')
      expect(h.coach.sections[0]?.text).toContain('three sections')
      expect(h.coach.suppressions).toBe(1)
      const coach = h.coach.agents[0]
      if (coach === undefined) throw new Error('the Coach Agent was not created')
      // The restriction is visible in the real registry: the shared tool stays,
      // every other global tool is hidden from the Coach.
      expect(h.ctx.tools.get('gd_practice', coach)).toBeDefined()
      expect(h.ctx.tools.get(PROBE_TOOL_NAME, coach)).toBeUndefined()
    } finally {
      await h.cleanup()
    }
  })

  it('labels Speaking Cards as optional and hands the revealed prefix to an early interruption', async () => {
    const h = await host()
    try {
      await h.service.submitDrillAttempt(submitting({
        interruptedEarly: true,
        latestTurnRevealedText: 'Let us open Stage 1 with the main operational trade-off',
      }), signal)
      const prompt = await h.coach.whenPrompted()

      expect(prompt).toContain('Recommended Speaking Cards (optional strategy and register references, never mandatory structure)')
      expect(prompt).toContain('open_summary')
      expect(prompt).toContain('interrupted after the revealed prefix')
      expect(prompt).toContain('Let us open Stage 1 with the main operational trade-off')
      expect(prompt).toContain('Fairness rule')
      expect(prompt).toContain('the student corrected the speech-recognition transcript')
      expect(prompt).not.toMatch(/waitTimeMs|speakingTimeMs|comprehensionTimeMs/)
    } finally {
      await h.cleanup()
    }
  })

  it('streams the review without its trailing JSON block and merges the structured evaluation', async () => {
    const h = await host()
    try {
      const attempt = await h.service.submitDrillAttempt(submitting(), signal)
      await h.coach.whenPrompted()

      const frames: Array<{ type: string; markdown?: string }> = []
      const stream = (async () => {
        for await (const event of h.service.followAttemptStream(attempt.id, signal)) frames.push(event)
      })()
      // Let the subscription attach before the deltas arrive, so each chunk is
      // observed as its own frame rather than one late accumulated snapshot.
      await new Promise(resolve => { setTimeout(resolve, 0) })

      h.coach.chunks(`${VALID_REVIEW}\n\n\`\`\`json\n`)
      h.coach.chunks(VALID_JSON_BODY.slice(0, 24))
      h.coach.chunks(`${VALID_JSON_BODY.slice(24)}\n\`\`\`\n`)
      h.coach.finish()
      await stream

      const markdown = frames
        .filter((frame): frame is { type: 'markdown'; markdown: string } => frame.type === 'markdown')
        .map(frame => frame.markdown)
      expect(markdown.length).toBeGreaterThan(1)
      for (const frame of markdown) {
        expect(frame).not.toContain('```')
        expect(frame).not.toContain('overallSummary')
      }
      // Later frames keep the earlier Markdown: the panel never blanks mid-stream.
      expect(markdown.at(-1)).toContain('## Overall')
      expect(markdown.at(-1)).toContain('## Polished spoken version')
      expect(markdown.at(-1)?.endsWith('depot grid capacity.')).toBe(true)

      const completed = await vi.waitFor(async () => {
        const current = await snapshot(h, attempt.id)
        expect(current.status).toBe('completed')
        return current
      })
      expect(completed.evaluation).toMatchObject({
        overallSummary: 'Names the trade-off but not the metric.',
        actionableTips: ['Ask for the priority metric explicitly.'],
      })
      expect(completed.evaluation?.rawMarkdown).toBe(VALID_REVIEW)
      expect(completed.evaluation?.dimensions).toEqual([
        { key: 'task_response', label: 'Task response', score: 3, comment: 'Add the priority metric.' },
      ])
    } finally {
      await h.cleanup()
    }
  })

  it('keeps the raw review as completed when the trailing JSON is malformed or missing', async () => {
    const h = await host()
    try {
      const malformed = await h.service.submitDrillAttempt(submitting(), signal)
      await h.coach.whenPrompted()
      h.coach.chunks(`${VALID_REVIEW}\n\n\`\`\`json\n{"overallSummary": oops}\n\`\`\``)
      h.coach.finish()
      const afterMalformed = await vi.waitFor(async () => {
        const current = await snapshot(h, malformed.id)
        expect(current.status).toBe('completed')
        return current
      })
      expect(afterMalformed.evaluation).toEqual({
        overallSummary: '',
        dimensions: [],
        rawMarkdown: VALID_REVIEW,
      })

      const missing = await h.service.submitDrillAttempt(submitting(), signal)
      await h.coach.whenPrompted()
      h.coach.chunks(VALID_REVIEW)
      h.coach.finish()
      const afterMissing = await vi.waitFor(async () => {
        const current = await snapshot(h, missing.id)
        expect(current.status).toBe('completed')
        return current
      })
      expect(afterMissing.evaluation).toEqual({
        overallSummary: '',
        dimensions: [],
        rawMarkdown: VALID_REVIEW,
      })
    } finally {
      await h.cleanup()
    }
  })

  it('fails the attempt when the Coach errors and retries it with the saved transcript and timings', async () => {
    const h = await host()
    try {
      const attempt = await h.service.submitDrillAttempt(submitting(), signal)
      await h.coach.whenPrompted()
      h.coach.failTurn()

      const failed = await vi.waitFor(async () => {
        const current = await snapshot(h, attempt.id)
        expect(current.status).toBe('failed')
        return current
      })
      expect(failed.failureReason).toBe(COACH_ERROR)
      expect(failed.editedTranscript).toBe('Actually, the trade-off is grid load.')
      expect(failed.waitTimeMs).toBe(1234)
      expect(failed.speakingTimeMs).toBe(56789)

      const retried = await h.service.retryDrillAttempt(failed.id, signal)
      expect(retried.status).toBe('submitting')
      expect(retried.failureReason).toBeUndefined()
      expect(retried.editedTranscript).toBe(failed.editedTranscript)
      expect(retried.waitTimeMs).toBe(1234)
      expect(retried.scenarioSnapshot).toEqual(failed.scenarioSnapshot)
      expect(retried.sessionId).not.toBe(failed.sessionId)

      const prompt = await h.coach.whenPrompted()
      expect(prompt).toContain('Actually, the trade-off is grid load.')
      h.coach.chunks(`${VALID_REVIEW}\n\n${VALID_JSON}`)
      h.coach.finish()

      const completed = await vi.waitFor(async () => {
        const current = await snapshot(h, failed.id)
        expect(current.status).toBe('completed')
        return current
      })
      expect(completed.evaluation?.overallSummary).toBe('Names the trade-off but not the metric.')
    } finally {
      await h.cleanup()
    }
  })

  it('rejects retries of unknown or non-failed attempts', async () => {
    const h = await host()
    try {
      const attempt = await h.service.submitDrillAttempt(submitting(), signal)
      await h.coach.whenPrompted()

      const notRetryable = await h.service.retryDrillAttempt(attempt.id, signal).catch((error: unknown) => error)
      expect(remoteErrorOf(notRetryable)).toMatchObject({
        code: 'gd-practice/attempt-not-retryable',
        details: { attemptId: attempt.id, status: 'submitting' },
      })

      const missing = await h.service.retryDrillAttempt('missing-attempt', signal).catch((error: unknown) => error)
      expect(remoteErrorOf(missing)).toMatchObject({
        code: 'gd-practice/attempt-not-found',
        details: { attemptId: 'missing-attempt' },
      })
    } finally {
      await h.cleanup()
    }
  })

  it('recovers a stale submitting attempt on Host restart and retries it cleanly', async () => {
    const workspace = await createWorkspace()
    const first = await createHost({ workspace, keepWorkspace: true })
    let stale: DrillAttempt
    try {
      stale = await first.service.submitDrillAttempt(submitting(), signal)
      await first.coach.whenPrompted()
    } finally {
      await first.cleanup()
    }

    const second = await createHost({ workspace })
    try {
      const recovered = await snapshot(second, stale.id)
      expect(recovered).toMatchObject({
        id: stale.id,
        status: 'failed',
        failureReason: HOST_RESTARTED,
        editedTranscript: 'Actually, the trade-off is grid load.',
        waitTimeMs: 1234,
        speakingTimeMs: 56789,
        comprehensionTimeMs: 3210,
        scenarioSnapshot: stale.scenarioSnapshot,
      })

      const retried = await second.service.retryDrillAttempt(recovered.id, signal)
      expect(retried.status).toBe('submitting')
      await second.coach.whenPrompted()
      second.coach.chunks(`${VALID_REVIEW}\n\n${VALID_JSON}`)
      second.coach.finish()
      await vi.waitFor(async () => {
        expect((await snapshot(second, recovered.id)).status).toBe('completed')
      })
    } finally {
      await second.cleanup()
    }
  })

  it('keeps evaluating after the follower leaves and disposes the handle once the turn ends', async () => {
    const h = await host()
    try {
      const attempt = await h.service.submitDrillAttempt(submitting(), signal)
      await h.coach.whenPrompted()

      expect(await h.service.releaseAttemptHandle(attempt.id, signal)).toBe(false)

      const controller = new AbortController()
      const follower = (async () => {
        try {
          for await (const event of h.service.followAttemptStream(attempt.id, controller.signal)) void event
        } catch (error: unknown) {
          if (!controller.signal.aborted) throw error
        }
      })()
      await new Promise(resolve => { setTimeout(resolve, 0) })
      controller.abort()
      await follower
      expect(h.coach.disposed).toHaveLength(0)
      expect((await snapshot(h, attempt.id)).status).toBe('submitting')

      h.coach.chunks(`${VALID_REVIEW}\n\n${VALID_JSON}`)
      h.coach.finish()

      await vi.waitFor(async () => {
        expect((await snapshot(h, attempt.id)).status).toBe('completed')
        expect(h.coach.disposed).toHaveLength(1)
      })
    } finally {
      await h.cleanup()
    }
  })

  it('delivers the terminal snapshot to a follower that resumes while the result is persisted', async () => {
    const h = await host()
    try {
      const attempt = await h.service.submitDrillAttempt(submitting(), signal)
      await h.coach.whenPrompted()
      h.coach.chunks(VALID_REVIEW)
      // The completion has already started here and its store write is still in
      // flight: with a status flip before the write, this follower would see a
      // terminal run, stop, and never receive the terminal snapshot.
      h.coach.finish()

      const frames: AttemptStreamEvent[] = []
      for await (const event of h.service.followAttemptStream(attempt.id, signal)) frames.push(event)

      const snapshots = frames.filter(
        (event): event is Extract<AttemptStreamEvent, { type: 'attempt' }> => event.type === 'attempt',
      )
      expect(snapshots.at(-1)?.attempt.status).toBe('completed')
      expect(snapshots.at(-1)?.attempt.evaluation?.rawMarkdown).toBe(VALID_REVIEW)
    } finally {
      await h.cleanup()
    }
  })

  it('streams a deck complete history while list_attempts keeps its bounded page', async () => {
    const h = await host()
    try {
      for (let index = 0; index < 25; index += 1) {
        const attempt = await h.service.submitDrillAttempt(submitting(), signal)
        await h.coach.whenPrompted()
        h.coach.finish()
        expect(DrillAttemptSchema.safeParse(attempt).success).toBe(true)
      }
      // Every write lands before the stream is read, so the assertions below
      // compare against a settled history.
      await vi.waitFor(async () => {
        const page = await h.service.listAttempts({ deckId: 'sample-deck', limit: 50 }, signal)
        expect(page.attempts).toHaveLength(25)
        expect(page.attempts.every(candidate => candidate.status === 'completed')).toBe(true)
      })

      const controller = new AbortController()
      const frames: StoreEvent[] = []
      const follower = (async () => {
        for await (const event of h.service.followStore('sample-deck', controller.signal)) frames.push(event)
      })()
      await new Promise(resolve => { setTimeout(resolve, 0) })
      expect(frames).toHaveLength(1)
      expect(frames[0]?.type).toBe('attempts')
      if (frames[0]?.type !== 'attempts') throw new Error('the first store frame was not an attempt history')
      expect(frames[0].attempts).toHaveLength(25)

      // A later change republishes the whole history, not the bounded Agent page.
      await h.service.submitDrillAttempt(submitting(), signal)
      await vi.waitFor(() => { expect(frames).toHaveLength(2) })
      controller.abort()
      await follower
      const latest = frames[1]
      if (latest?.type !== 'attempts') throw new Error('the second store frame was not an attempt history')
      expect(latest.attempts).toHaveLength(26)

      // The Agent-facing read keeps its own bound.
      expect((await h.service.listAttempts({ deckId: 'sample-deck' }, signal)).attempts)
        .toHaveLength(ATTEMPT_LIST_LIMIT)
    } finally {
      await h.cleanup()
    }
  })

  it('inherits the outer Session model and reasoning effort unless a Coach model is configured', async () => {
    const parent = outerAgent({
      id: 'outer-session',
      agentOptions: { provider: 'outer-provider', model: 'outer-model', reasoningEffort: 'high' as never },
      request: { provider: 'request-provider', model: 'request-model', reasoningEffort: 'low' },
    })
    const inherited = await host({ parent })
    try {
      await inherited.service.submitDrillAttempt(submitting(), signal)
      await inherited.coach.whenPrompted()
      expect(inherited.coach.creates[0]?.agentOptions).toMatchObject({
        provider: 'request-provider',
        model: 'request-model',
        reasoningEffort: 'low',
      })
    } finally {
      await inherited.cleanup()
    }

    const fallback = await host({ defaultModel: { provider: 'default-provider', model: 'default-model' } })
    try {
      await fallback.service.submitDrillAttempt(submitting(), signal)
      await fallback.coach.whenPrompted()
      expect(fallback.coach.creates[0]?.agentOptions).toEqual({
        provider: 'default-provider',
        model: 'default-model',
      })
    } finally {
      await fallback.cleanup()
    }

    const configured = await host({
      config: {
        coachModel: { provider: 'coach-provider', model: 'coach-model', reasoningEffort: 'medium', maxTokens: 2048 },
      },
    })
    try {
      await configured.service.submitDrillAttempt(submitting(), signal)
      await configured.coach.whenPrompted()
      expect(configured.coach.creates[0]?.agentOptions).toMatchObject({
        provider: 'coach-provider',
        model: 'coach-model',
        reasoningEffort: 'medium',
        maxTokens: 2048,
      })
    } finally {
      await configured.cleanup()
    }
  })

  it('rejects submissions for unknown decks and scenarios', async () => {
    const h = await host()
    try {
      const deckFailure = await h.service
        .submitDrillAttempt(submitting({ deckId: 'missing-deck' }), signal)
        .catch((error: unknown) => error)
      expect(remoteErrorOf(deckFailure)).toMatchObject({
        code: 'gd-practice/deck-not-found',
        details: { deckId: 'missing-deck' },
      })

      const scenarioFailure = await h.service
        .submitDrillAttempt(submitting({ scenarioId: 'missing-scenario' }), signal)
        .catch((error: unknown) => error)
      expect(remoteErrorOf(scenarioFailure)).toMatchObject({
        code: 'gd-practice/scenario-not-found',
        details: { deckId: 'sample-deck', scenarioId: 'missing-scenario' },
      })
      expect(h.coach.creates).toHaveLength(0)
    } finally {
      await h.cleanup()
    }
  })
})
