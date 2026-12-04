/**
 * `gd_practice` Agent tool: one action-dispatched surface over the same
 * `GdPracticeService` operations the browser calls through `@Remote`, with the
 * Attempt lifecycle kept User-only and Coach Agents scoped to their own
 * attempt.
 *
 * Every call goes through the real tool registry, so arguments, agent
 * attribution, and results cross the same boundary a booted Host uses.
 */
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-system-prompt'
import Tools, { type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  COACH_HIDDEN_TIMING_KEYS,
  CoachAttemptDetailSchema,
  type DrillAttempt,
  type SubmitDrillAttempt,
} from '../src/attempt/model'
import { SOURCE_EXCERPT_MAX_CHARS } from '../src/deck/view'
import { createPracticeTool } from '../src/host/practice-tool'
import { createHost, outerAgent, PROBE_TOOL_NAME, type HostHarness } from './helpers/host'

const signal = new AbortController().signal

const REVIEW = [
  '## Overall',
  '',
  'The response is 3/15: the trade-off is named but the metric is missing.',
  '',
  '## Upgrades',
  '',
  '- "the trade off is grid load" → "the real constraint is depot grid capacity"',
  '',
  '## Polished spoken version',
  '',
  'The trade-off is real, and the deciding metric is depot grid capacity.',
].join('\n')

const SUBMISSION: SubmitDrillAttempt = {
  deckId: 'sample-deck',
  scenarioId: 'sc-01-opening-summary',
  parentSessionId: 'outer-session',
  inputMode: 'text',
  waitTimeMs: 1200,
  speakingTimeMs: 45_000,
  editedTranscript: 'The trade-off is grid load.',
  interruptedEarly: false,
  latestTurnRevealedText: '',
}

/** Operations the tool must never offer to any Agent. */
const USER_ONLY_ACTIONS = [
  'submit_drill_attempt',
  'retry_drill_attempt',
  'send_follow_up',
  'release_attempt_handle',
  'delete_drill_attempt',
] as const

interface ToolResult {
  action: string
  data: unknown
}

/** What the registry hands back for a rejected call. */
interface ToolFailure {
  message: string
  info?: { name?: string; code?: string }
}

type ToolCall = { ok: true; value: ToolResult } | { ok: false; error: ToolFailure }

let callCounter = 0

function practiceTool(h: HostHarness): ToolDefinition {
  const tool = h.ctx.tools.get('gd_practice')
  if (tool === undefined) throw new Error('the gd_practice tool is not registered')
  return tool
}

/** One registry dispatch, with the caller identity the pipeline attributes it to. */
async function callTool(
  h: HostHarness,
  args: Record<string, unknown>,
  agent?: Agent,
): Promise<ToolCall> {
  const result = await h.ctx.tools.execute({
    callId: ToolCallId(`gd-practice-call-${++callCounter}`),
    name: 'gd_practice',
    arguments: args,
    signal,
    ...agent === undefined ? {} : { agent },
  })
  if (result.isError) return { ok: false, error: result.error as ToolFailure }
  return { ok: true, value: result.value as unknown as ToolResult }
}

async function runTool(
  h: HostHarness,
  args: Record<string, unknown>,
  agent?: Agent,
): Promise<ToolResult> {
  const call = await callTool(h, args, agent)
  if (!call.ok) throw new Error(call.error.message)
  return call.value
}

async function toolFailure(
  h: HostHarness,
  args: Record<string, unknown>,
  agent?: Agent,
): Promise<ToolFailure> {
  const call = await callTool(h, args, agent)
  if (call.ok) throw new Error('the gd_practice call unexpectedly succeeded')
  return call.error
}

function actionEnum(tool: ToolDefinition): string[] {
  const properties = tool.parameters as { properties?: Record<string, { enum?: string[] }> }
  return properties.properties?.action?.enum ?? []
}

/** Submit one attempt and let its scripted Coach turn finish. */
async function completedAttempt(
  h: HostHarness,
  overrides: Partial<SubmitDrillAttempt> = {},
): Promise<DrillAttempt> {
  const attempt = await h.service.submitDrillAttempt({ ...SUBMISSION, ...overrides }, signal)
  await h.coach.whenPrompted()
  h.coach.chunks(REVIEW)
  h.coach.finish()
  return attempt
}

describe('gd_practice tool surface', () => {
  it('registers one action-dispatched tool that never exposes a User-only action', async () => {
    const h = await createHost()
    try {
      // The real registry holds this plugin tool plus the harness probe.
      expect(h.ctx.tools.schemas().map(schema => schema.name).sort())
        .toEqual([PROBE_TOOL_NAME, 'gd_practice'].sort())
      const tool = practiceTool(h)
      expect(tool.description.length).toBeGreaterThan(0)

      expect(actionEnum(tool)).toEqual([
        'list_decks',
        'reload_decks',
        'get_deck_overview',
        'get_scenario_detail',
        'get_source_excerpt',
        'list_attempts',
        'get_attempt_detail',
        'update_attempt_note',
      ])

      // Once a Coach Agent exists, its restricted surface names this tool and
      // hides every other global tool.
      await h.service.submitDrillAttempt(SUBMISSION, signal)
      await h.coach.whenPrompted()
      const coach = h.coach.agents[0]
      if (coach === undefined) throw new Error('the first Coach Agent was not created')
      expect(h.ctx.tools.get('gd_practice', coach)).toBeDefined()
      expect(h.ctx.tools.get(PROBE_TOOL_NAME, coach)).toBeUndefined()

      for (const action of USER_ONLY_ACTIONS) {
        expect(actionEnum(tool)).not.toContain(action)
        for (const caller of [undefined, coach, outerAgent({ id: 'outer-host' })]) {
          const refused = await toolFailure(h, { action }, caller)
          // Argument validation refuses the call before any service method runs.
          expect(refused.info?.name).toBe('ToolArgsError')
          expect(refused.message).toContain('must be one of')
        }
      }
    } finally {
      await h.cleanup()
    }
  })

  it('returns the same deck data the browser reads through @Remote', async () => {
    const h = await createHost()
    try {
      expect(await runTool(h, { action: 'list_decks' })).toEqual({
        action: 'list_decks',
        data: await h.service.listDecks(signal),
      })
      expect(await runTool(h, { action: 'get_deck_overview', deckId: 'sample-deck' })).toEqual({
        action: 'get_deck_overview',
        data: await h.service.getDeckOverview('sample-deck', signal),
      })
      expect(await runTool(h, {
        action: 'get_scenario_detail',
        deckId: 'sample-deck',
        scenarioId: 'sc-02-challenge-assumption',
      })).toEqual({
        action: 'get_scenario_detail',
        data: await h.service.getScenarioDetail('sample-deck', 'sc-02-challenge-assumption', signal),
      })
    } finally {
      await h.cleanup()
    }
  })

  it('fails with the reason the Remote call reports for the same input', async () => {
    const h = await createHost()
    try {
      const remoteFailure = await h.service.getDeckOverview('missing-deck', signal)
        .catch((error: unknown) => error)
      const refused = await toolFailure(h, { action: 'get_deck_overview', deckId: 'missing-deck' })
      expect(refused.message).toBe(remoteErrorOf(remoteFailure)?.message)
      expect(refused.info?.name).not.toBe('ToolArgsError')

      const missingParam = await toolFailure(h, { action: 'get_deck_overview' })
      expect(missingParam.message).toContain('deckId')
    } finally {
      await h.cleanup()
    }
  })
})

describe('gd_practice source excerpts', () => {
  it('bounds the excerpt and flags truncation instead of dumping the source', async () => {
    const h = await createHost()
    try {
      const excerpt = await runTool(h, { action: 'get_source_excerpt', deckId: 'sample-deck', sourceId: 'main-text' })
      expect(excerpt).toEqual({
        action: 'get_source_excerpt',
        data: await h.service.getSourceExcerpt('sample-deck', 'main-text', signal),
      })
      const read = excerpt.data as { source: { tag: string }; excerpt: string; truncated: boolean }
      expect(read.source.tag).toBe('M')
      expect(read.truncated).toBe(false)
      expect(read.excerpt).toContain('[M] Core tension: bus turnaround speed vs depot grid upgrades')
      expect(read.excerpt).toContain('[M] Site-matched hybrid strategy')
      // Evidence from other sources stays out of this excerpt.
      expect(read.excerpt).not.toContain('[A] Modular swap option')
      expect(read.excerpt).not.toContain('[B] Fast-charge strength')

      const deckFile = join(h.workspace.root, 'decks/sample-deck/scenarios/sc-01-opening-summary.yaml')
      const original = await readFile(deckFile, 'utf8')
      await writeFile(deckFile, original.replace(
        '- "[M] Core tension: bus turnaround speed vs depot grid upgrades"',
        `- "[M] Core tension: ${'long evidence '.repeat(200)}"`,
      ))
      await h.service.reloadDecks(signal)

      const bounded = await runTool(h, { action: 'get_source_excerpt', deckId: 'sample-deck', sourceId: 'main-text' })
      const wide = bounded.data as { excerpt: string; truncated: boolean }
      expect(wide.truncated).toBe(true)
      expect(wide.excerpt).toHaveLength(SOURCE_EXCERPT_MAX_CHARS)

      const remoteFailure = await h.service.getSourceExcerpt('sample-deck', 'missing-source', signal)
        .catch((error: unknown) => error)
      const refused = await toolFailure(h, { action: 'get_source_excerpt', deckId: 'sample-deck', sourceId: 'missing-source' })
      expect(refused.message).toBe(remoteErrorOf(remoteFailure)?.message)
      expect(refused.message).toContain('missing-source')
    } finally {
      await h.cleanup()
    }
  })
})

describe('gd_practice attempt history', () => {
  it('bounds the attempt page and reports truncation', async () => {
    const h = await createHost()
    try {
      for (let index = 0; index < 21; index += 1) await completedAttempt(h)

      const page = await runTool(h, { action: 'list_attempts', deckId: 'sample-deck' })
      const defaults = page.data as { attempts: DrillAttempt[]; truncated: boolean }
      expect(defaults.attempts).toHaveLength(20)
      expect(defaults.truncated).toBe(true)
      expect(defaults.attempts).toEqual(
        (await h.service.listAttempts({ deckId: 'sample-deck' }, signal)).attempts,
      )

      const small = (await runTool(h, { action: 'list_attempts', deckId: 'sample-deck', limit: 2 }))
        .data as { attempts: DrillAttempt[]; truncated: boolean }
      expect(small.attempts).toHaveLength(2)
      expect(small.truncated).toBe(true)

      const all = (await runTool(h, { action: 'list_attempts', deckId: 'sample-deck', limit: 50 }))
        .data as { attempts: DrillAttempt[]; truncated: boolean }
      expect(all.attempts).toHaveLength(21)
      expect(all.truncated).toBe(false)

      for (const limit of [0, 51]) {
        const refused = await toolFailure(h, { action: 'list_attempts', deckId: 'sample-deck', limit })
        expect(refused.message).toContain('limit')
      }
    } finally {
      await h.cleanup()
    }
  })

  it('returns the same attempt detail the browser cold-reads through @Remote', async () => {
    const h = await createHost()
    try {
      const attempt = await completedAttempt(h)
      const detail = await vi.waitFor(async () => {
        const data = (await runTool(h, { action: 'get_attempt_detail', attemptId: attempt.id }))
          .data as { attempt: DrillAttempt }
        expect(data.attempt.status).toBe('completed')
        return data
      })
      expect(detail).toEqual(await h.service.getAttemptDetail(attempt.id, signal))

      const remoteFailure = await h.service.getAttemptDetail('missing-attempt', signal)
        .catch((error: unknown) => error)
      const refused = await toolFailure(h, { action: 'get_attempt_detail', attemptId: 'missing-attempt' })
      expect(refused.message).toBe(remoteErrorOf(remoteFailure)?.message)
    } finally {
      await h.cleanup()
    }
  })

  it('never hands a Coach Agent the timing metrics of an attempt', async () => {
    const h = await createHost()
    try {
      const attempt = await completedAttempt(h, { comprehensionTimeMs: 3210 })
      const coach = h.coach.agents[0]
      if (coach === undefined) throw new Error('the first Coach Agent was not created')

      const coached = (await runTool(h, { action: 'get_attempt_detail', attemptId: attempt.id }, coach))
        .data as { attempt: Record<string, unknown>; followUps: unknown[] }
      expect(CoachAttemptDetailSchema.safeParse(coached).success).toBe(true)
      for (const key of COACH_HIDDEN_TIMING_KEYS) {
        expect(coached.attempt).not.toHaveProperty(key)
      }
      expect(coached.attempt.editedTranscript).toBe(SUBMISSION.editedTranscript)
      expect(coached.attempt.sessionId).toBe(attempt.sessionId)

      // Every attempt snapshot the tool hands a Coach is timing-free, including
      // the history page.
      const coachedPage = (await runTool(h, { action: 'list_attempts', deckId: 'sample-deck' }, coach))
        .data as { attempts: Array<Record<string, unknown>> }
      expect(coachedPage.attempts).toHaveLength(1)
      for (const key of COACH_HIDDEN_TIMING_KEYS) {
        expect(coachedPage.attempts[0]).not.toHaveProperty(key)
      }
      expect(CoachAttemptDetailSchema.shape.attempt.safeParse(coachedPage.attempts[0]).success).toBe(true)

      // The browser still reads the durable record, and an outer host Agent is
      // not a Coach: both keep every timing metric.
      expect((await h.service.getAttemptDetail(attempt.id, signal)).attempt).toMatchObject({
        waitTimeMs: 1200,
        speakingTimeMs: 45_000,
        comprehensionTimeMs: 3210,
      })
      const outer = (await runTool(
        h,
        { action: 'get_attempt_detail', attemptId: attempt.id },
        outerAgent({ id: 'outer-history' }),
      )).data as { attempt: DrillAttempt }
      expect(outer.attempt).toMatchObject({ waitTimeMs: 1200, speakingTimeMs: 45_000, comprehensionTimeMs: 3210 })
      const outerPage = (await runTool(
        h,
        { action: 'list_attempts', deckId: 'sample-deck' },
        outerAgent({ id: 'outer-history' }),
      )).data as { attempts: DrillAttempt[] }
      expect(outerPage.attempts[0]).toMatchObject({ waitTimeMs: 1200, speakingTimeMs: 45_000 })
    } finally {
      await h.cleanup()
    }
  })
})

describe('gd_practice review notes', () => {
  it('writes the note @Remote reads back and scopes a Coach Agent to its own attempt', async () => {
    const h = await createHost()
    try {
      const own = await completedAttempt(h)
      const other = await completedAttempt(h, { scenarioId: 'sc-02-challenge-assumption' })
      const coach = h.coach.agents[0]
      if (coach === undefined) throw new Error('the first Coach Agent was not created')

      // The registry attributes this call to the Coach Agent it names.
      const written = await runTool(h, { action: 'update_attempt_note', attemptId: own.id, note: 'own phrasing' }, coach)
      expect((written.data as DrillAttempt).userNote).toBe('own phrasing')
      expect((await h.service.getAttemptDetail(own.id, signal)).attempt.userNote).toBe('own phrasing')

      const remoteFailure = await h.ctx.agents.withInitiator(
        coach,
        () => h.service.updateAttemptNote(other.id, 'foreign phrasing', signal).catch((error: unknown) => error),
      )
      const foreign = await toolFailure(
        h,
        { action: 'update_attempt_note', attemptId: other.id, note: 'foreign phrasing' },
        coach,
      )
      expect(foreign.message).toBe(remoteErrorOf(remoteFailure)?.message)
      expect(foreign.message).toContain('may only annotate')
      expect((await h.service.getAttemptDetail(other.id, signal)).attempt.userNote).toBeUndefined()

      const outer = await runTool(
        h,
        { action: 'update_attempt_note', attemptId: other.id, note: 'outer phrasing' },
        outerAgent({ id: 'another-host-session' }),
      )
      expect((outer.data as DrillAttempt).userNote).toBe('outer phrasing')

      // A browser caller has no initiating Agent and may annotate any attempt.
      const cleared = await runTool(h, { action: 'update_attempt_note', attemptId: other.id, note: '' })
      expect((cleared.data as DrillAttempt).userNote).toBeUndefined()

      const remoteTooLong = await h.service.updateAttemptNote(own.id, 'x'.repeat(4001), signal)
        .catch((error: unknown) => error)
      const tooLong = await toolFailure(h, {
        action: 'update_attempt_note',
        attemptId: own.id,
        note: 'x'.repeat(4001),
      })
      expect(tooLong.message).toBe(remoteErrorOf(remoteTooLong)?.message)
    } finally {
      await h.cleanup()
    }
  })
})

describe('gd_practice deck reloads', () => {
  it('lets the outer host Agent reload decks while a Coach Agent only reads', async () => {
    const h = await createHost()
    try {
      // Prime the cached scan before the file changes on disk.
      expect((await h.service.getDeckOverview('sample-deck', signal)).scenarios[0]?.title)
        .toBe('Opening summary on bus fleet turnaround bottlenecks')
      const deckFile = join(h.workspace.root, 'decks/sample-deck/scenarios/sc-01-opening-summary.yaml')
      const original = await readFile(deckFile, 'utf8')
      await writeFile(deckFile, original.replace(
        'Opening summary on bus fleet turnaround bottlenecks',
        'Opening framing after a reload',
      ))

      await h.service.submitDrillAttempt(SUBMISSION, signal)
      await h.coach.whenPrompted()
      const coach = h.coach.agents[0]
      if (coach === undefined) throw new Error('the first Coach Agent was not created')

      // The Coach Session is subagent-origin, which is what keeps reloads with
      // the outer host Agent.
      expect(coach.session.header.origin).toBe('subagent')

      // A Coach Agent reads on demand but can never replace the deck scan.
      const coachReads = await runTool(h, { action: 'list_decks' }, coach)
      expect((coachReads.data as { decks: unknown[] }).decks).toHaveLength(1)

      const denied = await toolFailure(h, { action: 'reload_decks' }, coach)
      expect(denied.message).toContain('reserved for the outer host Agent')
      expect((await h.service.getDeckOverview('sample-deck', signal)).scenarios[0]?.title)
        .toBe('Opening summary on bus fleet turnaround bottlenecks')

      // The outer host Agent refreshes the same scan the browser reads.
      const reloaded = await runTool(h, { action: 'reload_decks' }, outerAgent({ id: 'outer-host' }))
      expect(reloaded).toEqual({ action: 'reload_decks', data: await h.service.listDecks(signal) })
      expect((await h.service.getDeckOverview('sample-deck', signal)).scenarios[0]?.title)
        .toBe('Opening framing after a reload')
    } finally {
      await h.cleanup()
    }
  })
})

describe('gd_practice registration', () => {
  it('passes the real tool registry schema validation', async () => {
    const ctx = new Context()
    ctx.provide('systemPrompt', {
      section: () => () => {},
      suppressRuntimeContext: () => () => {},
      tools: () => () => {},
    } as never)
    await ctx.plugin(Tools)
    try {
      const tool = createPracticeTool({} as never)
      const dispose = ctx.tools.register(tool)
      expect(ctx.tools.get('gd_practice')).toBe(tool)
      expect(ctx.tools.schemas().map(schema => schema.name)).toEqual(['gd_practice'])
      dispose()
      expect(ctx.tools.get('gd_practice')).toBeUndefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
