/**
 * Host integration seam for Drill Attempt persistence, Coach Agent context
 * isolation, review streaming, JSON fallback, restart recovery, and retry.
 *
 * Everything here goes through the public `gdPractice` Remote surface; only the
 * outer ports (filesystem, storage domain, agent registry) are fixtures.
 */
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'

import { AttemptStore } from '../src/host/attempt-store.js'
import { apply, Config } from '../src/host/index.js'
import { GdPracticeService } from '../src/host/service.js'
import type { AttemptStreamEvent, DrillAttempt, DrillSubmissionInput } from '../src/shared/contract.js'
import { memoryFacility, type MemoryFacility } from './support/attempt-storage.js'
import { scriptedCoach, type ScriptedCoach } from './support/coach-agents.js'
import { createFixtureWorkspace, type FixtureWorkspace } from './support/fixture-decks.js'
import { recordingTools } from './support/tool-registry.js'
import { testFileSystem } from './support/workspace-fs.js'

const SCENARIO = 'sc-01-opening-summary'
const DECK = 'sample-deck'
const COACH_TIMINGS = /12345|12\.3s|1234|1[.,]8s|42[.,]0s|waitTimeMs|speakingTimeMs|comprehensionTimeMs/u

/** One answered turn with distinctive timings, so a prompt leak is unmistakable. */
function submission(overrides: Partial<DrillSubmissionInput> = {}): DrillSubmissionInput {
  return {
    scenarioId: SCENARIO,
    editedTranscript: 'We should phase the swap programme by substation headroom.',
    comprehensionTimeMs: 12_345,
    waitTimeMs: 1_800,
    speakingTimeMs: 42_000,
    interruptedEarly: false,
    latestTurnRevealedText: '',
    inputMode: 'text',
    ...overrides,
  }
}

interface Mounted {
  ctx: Context
  service: GdPracticeService
  facility: MemoryFacility
  coach: ScriptedCoach
  workspace: FixtureWorkspace
}

const mounted: Mounted[] = []

/** Mount the service over the fixture deck, an in-memory domain, and a scripted registry. */
async function mount(options: {
  seed?: DrillAttempt[]
  tools?: readonly string[]
  coachConfig?: { provider: string; model: string; reasoningEffort?: string }
  liveSessions?: Record<string, { provider?: string; model?: string; reasoningEffort?: string }>
} = {}): Promise<Mounted> {
  const workspace = await createFixtureWorkspace()
  const ctx = new Context()
  const coach = scriptedCoach({ tools: options.tools, liveSessions: options.liveSessions })
  const facility = memoryFacility(options.seed)
  ctx.provide('fs', testFileSystem(workspace.base))
  ctx.provide('agents', coach.agents)
  ctx.provide('workingDirectory', { defaultDirectory: '/tmp/gd-drill' })
  ctx.provide('agentDefaultModel', {
    currentSelection: () => ({ provider: 'deepseek', model: 'outer-chat', reasoningEffort: 'high' }),
  })
  await ctx.plugin(GdPracticeService, {
    decksRoot: 'local-prep',
    defaultWpm: 150,
    store: await AttemptStore.open(facility),
    coach: {
      ...options.coachConfig === undefined ? {} : { model: options.coachConfig },
      commentLanguage: 'en',
    },
  })
  const instance: Mounted = { ctx, service: ctx.get('gdPractice') as GdPracticeService, facility, coach, workspace }
  mounted.push(instance)
  return instance
}

/** Start a fresh Host process over the records a previous one left behind. */
async function restart(previous: Mounted): Promise<Mounted> {
  const workspace = await createFixtureWorkspace()
  const ctx = new Context()
  const coach = scriptedCoach()
  const facility = memoryFacility([...previous.facility.records.values()])
  ctx.provide('fs', testFileSystem(workspace.base))
  ctx.provide('agents', coach.agents)
  ctx.provide('storageDomain', facility)
  ctx.provide('tools', recordingTools().service as never)
  ctx.provide('workingDirectory', { defaultDirectory: '/tmp/gd-drill' })
  ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'deepseek', model: 'outer-chat' }) })
  await apply(ctx, Config({}) as Config)
  const instance: Mounted = { ctx, service: ctx.get('gdPractice') as GdPracticeService, facility, coach, workspace }
  mounted.push(instance)
  return instance
}

afterEach(async () => {
  for (const instance of mounted.splice(0)) {
    await instance.ctx.fiber.dispose()
    await instance.workspace.dispose()
  }
})

/** Let every queued promise and stream iteration run. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 6; turn += 1) await new Promise(resolve => setTimeout(resolve, 0))
}

/** The Turn 1 prompt text one Coach Session received. */
function promptOf(coach: ScriptedCoach): string {
  const message = coach.session().followups.at(-1)
  if (message === undefined) throw new Error('the Coach Agent received no prompt')
  return message.content.map(block => block.text).join('\n')
}

/** Open one review stream and collect its items. */
function openStream(service: GdPracticeService, attemptId: string): {
  events: AttemptStreamEvent[]
  close: () => void
  done: Promise<void>
} {
  const controller = new AbortController()
  const events: AttemptStreamEvent[] = []
  const done = (async () => {
    for await (const event of service.followAttemptStream(attemptId, controller.signal)) {
      events.push(event)
    }
  })()
  return { events, close: () => { controller.abort() }, done }
}

describe('Drill Attempt persistence', () => {
  it('stores a submitting attempt with an immutable scenario snapshot and a subagent Coach Session', async () => {
    const { service, coach } = await mount()

    const attempt = await service.submitDrillAttempt(DECK, submission(), 'outer-session')

    expect(attempt.status).toBe('submitting')
    expect(attempt.parentSessionId).toBe('outer-session')
    expect(attempt.scenarioSnapshot.title).toBe('Opening summary on bus fleet turnaround bottlenecks')
    expect(attempt.scenarioSnapshot.stage).toBe('Stage 1: Critical Text Evaluation')
    expect(attempt.scenarioSnapshot.interruptedEarly).toBe(false)
    expect(attempt.scenarioSnapshot.latestTurnText.length).toBeGreaterThan(20)
    expect(attempt.waitTimeMs).toBe(1_800)
    expect(attempt.speakingTimeMs).toBe(42_000)
    expect(attempt.comprehensionTimeMs).toBe(12_345)
    expect(attempt.editedTranscript).toBe('We should phase the swap programme by substation headroom.')

    const created = coach.session()
    expect(created.options.meta).toEqual({
      cwd: '/tmp/gd-drill',
      parentSession: 'outer-session',
      origin: 'subagent',
    })
    // The outer chat's route is inherited untouched, reasoning effort included.
    expect(created.options.agentOptions).toEqual({
      provider: 'deepseek',
      model: 'outer-chat',
      reasoningEffort: 'high',
    })
    expect(created.followups).toHaveLength(1)
    // The Coach's own scope still owns its prompt and tool restrictions while it works.
    expect(created.released).toBe(0)
  })

  it('inherits the submitting Session route, reasoning effort untouched', async () => {
    const { service, coach } = await mount({
      liveSessions: {
        'outer-session': { provider: 'other-provider', model: 'outer-session-model', reasoningEffort: 'low' },
      },
    })

    await service.submitDrillAttempt(DECK, submission(), 'outer-session')

    expect(coach.session().options.agentOptions).toEqual({
      provider: 'other-provider',
      model: 'outer-session-model',
      reasoningEffort: 'low',
    })
  })

  it('uses the configured Coach route verbatim when the plugin row sets one', async () => {
    const { service, coach } = await mount({
      coachConfig: { provider: 'custom', model: 'reviewer', reasoningEffort: 'low' },
    })

    await service.submitDrillAttempt(DECK, submission())

    expect(coach.session().options.agentOptions).toEqual({
      provider: 'custom',
      model: 'reviewer',
      reasoningEffort: 'low',
    })
    // No outer Session id is provenance only, never a fake lineage.
    expect(coach.session().options.meta).toEqual({ cwd: '/tmp/gd-drill', origin: 'subagent' })
  })

  it('recovers attempts a Host restart stranded as submitting, keeping the answer and timings', async () => {
    const crashed = await mount()
    const stranded = await crashed.service.submitDrillAttempt(DECK, submission(), 'outer-session')
    expect(stranded.status).toBe('submitting')

    const restarted = await restart(crashed)

    const recovered = restarted.facility.records.get(stranded.id)
    expect(recovered?.status).toBe('failed')
    expect(recovered?.failureReason).toBe('host_restarted')
    expect(recovered?.editedTranscript).toBe(stranded.editedTranscript)
    expect(recovered?.waitTimeMs).toBe(1_800)
    expect(recovered?.speakingTimeMs).toBe(42_000)
    expect(recovered?.comprehensionTimeMs).toBe(12_345)
    // The recovered attempt is retryable without re-answering the turn.
    expect((await restarted.service.retryDrillAttempt(stranded.id)).status).toBe('submitting')
  })
})

describe('Coach Agent Turn 1 context', () => {
  it('physically omits the wait, speaking, and comprehension timings', async () => {
    const { service, coach } = await mount()

    await service.submitDrillAttempt(DECK, submission())

    const prompt = promptOf(coach)
    expect(prompt).toContain('We should phase the swap programme by substation headroom.')
    expect(prompt).not.toMatch(COACH_TIMINGS)
  })

  it('passes the revealed prefix and the full turn when the reader interrupted early', async () => {
    const { service, coach } = await mount()
    const detail = await service.getScenarioDetail(DECK, SCENARIO)

    await service.submitDrillAttempt(DECK, submission({
      interruptedEarly: true,
      latestTurnRevealedText: 'Let us',
    }))

    const prompt = promptOf(coach)
    expect(prompt).toContain('"Let us"')
    expect(prompt).toMatch(/Interrupted turn/u)
    expect(prompt).toMatch(/do not count unread words against the learner/iu)
    // The unrevealed tail travels too, as context the coach must not penalise.
    expect(prompt).toContain(detail?.latestTurn.text ?? 'missing turn')
  })

  it('offers the Speaking Cards as optional references and the rubric as the score scale', async () => {
    const { service, coach } = await mount()

    await service.submitDrillAttempt(DECK, submission())

    const prompt = promptOf(coach)
    expect(prompt).toMatch(/optional references, not an answer key/u)
    expect(prompt).toMatch(/Taking a different angle is fine/u)
    expect(prompt).toContain('key "')
    expect(prompt).toMatch(/max \d+/u)
    // Every Speaking Card field the deck authors: id, move type, sources, cue, outline, script.
    expect(prompt).toContain('card "sc-01-open-frame" (open_summary)')
    expect(prompt).toContain('Sources: [M] [A]')
    const system = coach.session().sections.at(0)
    expect(system?.complete).toBe(true)
    expect(system?.text).toMatch(/Never comment on how long the learner waited/u)
    expect(system?.text).toMatch(/Never comment on pronunciation/u)
    expect(system?.text).toMatch(/```json/u)
    expect(coach.session().runtimeContextSuppressed).toBe(true)
  })

  it('restricts the Coach Agent to the plugin tool surface', async () => {
    const withoutTool = await mount()
    await withoutTool.service.submitDrillAttempt(DECK, submission())
    expect(withoutTool.coach.session().restrictions).toEqual([{ allow: [] }])

    const withTool = await mount({ tools: ['gd_practice'] })
    await withTool.service.submitDrillAttempt(DECK, submission())
    expect(withTool.coach.session().restrictions).toEqual([{ allow: ['gd_practice'] }])
  })
})

describe('Review streaming', () => {
  it('hides the trailing structured block while the review streams', async () => {
    const { service, coach } = await mount()
    const attempt = await service.submitDrillAttempt(DECK, submission())
    const stream = openStream(service, attempt.id)
    await settle()

    coach.stream('## Overall\nSolid stance')
    await settle()
    coach.stream(' on substation headroom.\n\n```js')
    await settle()
    coach.stream('on\n{"overallSummary":"Good')
    await settle()

    const reviews = stream.events.filter(event => event.kind === 'review')
    expect(reviews.at(-1)).toEqual({
      kind: 'review',
      markdown: '## Overall\nSolid stance on substation headroom.',
      status: 'submitting',
    })
    const visible = reviews.map(event => event.kind === 'review' ? event.markdown : '').join('\n')
    expect(visible).not.toMatch(/```|overallSummary/u)

    stream.close()
    await stream.done
  })

  it('persists the structured evaluation, settles the stream, and disposes the handle', async () => {
    const { service, coach, facility } = await mount()
    const attempt = await service.submitDrillAttempt(DECK, submission())
    const stream = openStream(service, attempt.id)
    await settle()

    coach.stream('## Overall\nGood structure.\n\n')
    coach.stream('```json\n{"overallSummary":"Good structure.","dimensions":[{"key":"clarity","label":"Clarity","score":8,"comment":"Clear"}],"actionableTips":["Trim the aside"]}\n```')
    await settle()
    coach.endTurn()
    await settle()

    const settled = stream.events.at(-1)
    expect(settled?.kind).toBe('settled')
    if (settled?.kind !== 'settled') throw new Error('the stream did not settle')
    expect(settled.attempt.status).toBe('completed')
    expect(settled.attempt.evaluation).toEqual({
      overallSummary: 'Good structure.',
      dimensions: [{ key: 'clarity', label: 'Clarity', score: 8, comment: 'Clear' }],
      actionableTips: ['Trim the aside'],
      rawMarkdown: '## Overall\nGood structure.',
    })
    expect(facility.records.get(attempt.id)?.status).toBe('completed')
    expect(coach.session().disposed).toBe(true)
    // Disposal is what releases the Coach's prompt section, tool restriction,
    // and the turn listeners its evaluation subscribed.
    expect(coach.session().released).toBe(2)
    await stream.done
  })

  it('treats a token-truncated turn as a failed review the learner can retry', async () => {
    const { service, coach, facility } = await mount()
    const attempt = await service.submitDrillAttempt(DECK, submission())
    await settle()

    coach.stream('## Overall\nTruncated')
    coach.endTurn({ kind: 'max-tokens' })
    await settle()

    expect(facility.records.get(attempt.id)?.status).toBe('failed')
    expect(facility.records.get(attempt.id)?.failureReason).toBe('max-tokens')
    await expect(service.retryDrillAttempt(attempt.id)).resolves.toMatchObject({ status: 'submitting' })
  })

  it('keeps the markdown review when the structured block is malformed', async () => {
    const { service, coach, facility } = await mount()
    const attempt = await service.submitDrillAttempt(DECK, submission())
    await settle()

    coach.stream('## Overall\nGood structure.\n\n```json\n{"overallSummary": broken}\n```')
    coach.endTurn()
    await settle()

    const settled = facility.records.get(attempt.id)
    expect(settled?.status).toBe('completed')
    expect(settled?.evaluation).toEqual({
      overallSummary: '',
      dimensions: [],
      rawMarkdown: '## Overall\nGood structure.',
    })
  })

  it('serves an already settled review from storage to a late subscriber', async () => {
    const { service, coach } = await mount()
    const attempt = await service.submitDrillAttempt(DECK, submission())
    await settle()
    coach.stream('## Overall\nDone.')
    coach.endTurn()
    await settle()

    const stream = openStream(service, attempt.id)
    await settle()
    stream.close()
    await stream.done

    expect(stream.events).toHaveLength(2)
    expect(stream.events[0]).toEqual({ kind: 'review', markdown: '## Overall\nDone.', status: 'completed' })
    const settled = stream.events[1]
    expect(settled?.kind).toBe('settled')
    if (settled?.kind !== 'settled') throw new Error('the stored review did not settle')
    expect(settled.attempt.id).toBe(attempt.id)
    expect(settled.attempt.status).toBe('completed')
  })

  it('fails the attempt when the Coach turn errors, keeping it retryable', async () => {
    const { service, coach, facility } = await mount()
    const attempt = await service.submitDrillAttempt(DECK, submission())
    await settle()

    coach.stream('## Overall\nPartial')
    coach.endTurn({ kind: 'error', error: { message: 'provider unavailable' } })
    await settle()

    const settled = facility.records.get(attempt.id)
    expect(settled?.status).toBe('failed')
    expect(settled?.failureReason).toBe('provider unavailable')
    expect(settled?.editedTranscript).toBe(submission().editedTranscript)
    expect(coach.session().disposed).toBe(true)
  })
})

describe('Failed attempt recovery', () => {
  it('retries a failed attempt with its saved transcript and timers', async () => {
    const { service, coach, facility } = await mount()
    const attempt = await service.submitDrillAttempt(DECK, submission())
    await settle()
    coach.endTurn({ kind: 'error', error: { message: 'provider unavailable' } })
    await settle()

    const retried = await service.retryDrillAttempt(attempt.id)

    expect(retried.id).toBe(attempt.id)
    expect(retried.status).toBe('submitting')
    expect(retried.sessionId).not.toBe(attempt.sessionId)
    expect(retried.waitTimeMs).toBe(1_800)
    expect(retried.speakingTimeMs).toBe(42_000)
    expect(retried.comprehensionTimeMs).toBe(12_345)
    expect(retried.failureReason).toBeUndefined()
    expect(promptOf(coach)).toContain('We should phase the swap programme by substation headroom.')
    expect(coach.sessions).toHaveLength(2)

    coach.endTurn()
    await settle()
    expect(facility.records.get(attempt.id)?.status).toBe('completed')
  })

  it('refuses to retry an attempt that is not failed', async () => {
    const { service } = await mount()
    const attempt = await service.submitDrillAttempt(DECK, submission())

    await expect(service.retryDrillAttempt(attempt.id)).rejects.toThrow(/not retryable/u)
  })
})

describe('Drill Attempt deletion', () => {
  it('disposes the live Coach Session of the attempt it removes', async () => {
    const { service, coach, facility } = await mount()
    const attempt = await service.submitDrillAttempt(DECK, submission(), 'outer-session')
    await settle()
    expect(coach.session().disposed).toBe(false)

    expect(await service.deleteDrillAttempt(attempt.id)).toBe(true)

    expect(coach.session().disposed).toBe(true)
    expect(facility.records.has(attempt.id)).toBe(false)
  })

  it('never resurrects a deleted attempt whose evaluation was still streaming', async () => {
    const { service, coach, facility } = await mount()
    const attempt = await service.submitDrillAttempt(DECK, submission())
    await settle()

    await service.deleteDrillAttempt(attempt.id)
    coach.stream('## Overall\nLate review')
    coach.endTurn()
    await settle()

    expect(facility.records.has(attempt.id)).toBe(false)
    expect(coach.session().disposed).toBe(true)
  })
})
