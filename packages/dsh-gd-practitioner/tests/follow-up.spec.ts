/**
 * Host integration seam for historical playback, lazy follow-up coaching, and
 * the personal review note.
 *
 * Everything goes through the public `gdPractice` Remote surface. The Session
 * log is a scripted `ctx.sessionQuery`, the Coach registry is the scripted
 * agent fixture, and the attempt table is the in-memory storage domain.
 */
import { readFile } from 'node:fs/promises'

import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'

import { AttemptStore } from '../src/host/attempt-store.js'
import {
  ATTEMPT_BUSY,
  ATTEMPT_NOT_READY,
  NOTE_TOO_LONG,
} from '../src/host/follow-up.js'
import { GdPracticeService } from '../src/host/service.js'
import { MAX_ATTEMPT_NOTE_LENGTH } from '../src/shared/contract.js'
import type { DrillAttempt, FollowUpStreamEvent } from '../src/shared/contract.js'
import { memoryFacility, type MemoryFacility } from './support/attempt-storage.js'
import { scriptedCoach, type ScriptedCoach } from './support/coach-agents.js'
import { createFixtureWorkspace, type FixtureWorkspace } from './support/fixture-decks.js'
import {
  assistantMessageEvent,
  sessionLogs,
  turnEndEvent,
  turnStartEvent,
  userMessageEvent,
  type SessionLogs,
} from './support/session-logs.js'
import { testFileSystem } from './support/workspace-fs.js'

const DECK = 'sample-deck'
const SCENARIO = 'sc-01-opening-summary'
const SESSION = 'coach-session'

/** One completed attempt, as the storage domain holds it. */
function completedAttempt(overrides: Partial<DrillAttempt> = {}): DrillAttempt {
  return {
    id: 'attempt-1',
    deckId: DECK,
    scenarioId: SCENARIO,
    parentSessionId: 'outer-a',
    scenarioSnapshot: {
      title: 'Opening summary on bus fleet turnaround bottlenecks',
      stage: 'Stage 1: Critical Text Evaluation',
      latestTurnSpeaker: 'Chen',
      latestTurnText: 'Let us start with turnaround time.',
      latestTurnRevealedText: '',
      interruptedEarly: false,
    },
    status: 'completed',
    createdAt: '2026-01-01T00:00:00.000Z',
    lastActiveAt: '2026-01-01T00:00:00.000Z',
    comprehensionTimeMs: 4_000,
    waitTimeMs: 1_800,
    speakingTimeMs: 42_000,
    inputMode: 'text',
    editedTranscript: 'A hybrid rollout by substation headroom.',
    sessionId: SESSION,
    followUpCount: 0,
    evaluation: {
      overallSummary: 'Solid.',
      dimensions: [{ key: 'clarity', label: 'Clarity', score: 8, comment: 'Clear' }],
      actionableTips: ['Trim the aside'],
      rawMarkdown: '## Overall\nSolid stance.',
    },
    ...overrides,
  }
}

interface Mounted {
  ctx: Context
  service: GdPracticeService
  facility: MemoryFacility
  coach: ScriptedCoach
  logs: SessionLogs
  workspace: FixtureWorkspace
}

const mounted: Mounted[] = []

/** Mount the service over the fixture deck, an in-memory domain, and scripted outer ports. */
async function mount(options: { seed?: DrillAttempt[]; logs?: SessionLogs } = {}): Promise<Mounted> {
  const workspace = await createFixtureWorkspace()
  const ctx = new Context()
  const coach = scriptedCoach()
  const facility = memoryFacility(options.seed)
  const logs = options.logs ?? sessionLogs()
  ctx.provide('fs', testFileSystem(workspace.base))
  ctx.provide('agents', coach.agents)
  ctx.provide('sessionQuery', logs.query)
  ctx.provide('workingDirectory', { defaultDirectory: '/tmp/gd-drill' })
  ctx.provide('agentDefaultModel', {
    currentSelection: () => ({ provider: 'deepseek', model: 'outer-chat' }),
  })
  await ctx.plugin(GdPracticeService, {
    decksRoot: 'local-prep',
    defaultWpm: 150,
    store: await AttemptStore.open(facility),
    coach: { commentLanguage: 'en' },
  })
  const instance: Mounted = {
    ctx,
    service: ctx.get('gdPractice') as GdPracticeService,
    facility,
    coach,
    logs,
    workspace,
  }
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

/** Open one follow-up stream and collect its items. */
function openFollowUp(
  service: GdPracticeService,
  attemptId: string,
  question: string,
): { events: FollowUpStreamEvent[]; close: () => void; done: Promise<void> } {
  const controller = new AbortController()
  const events: FollowUpStreamEvent[] = []
  const done = (async () => {
    for await (const event of service.sendFollowUp(attemptId, question, controller.signal)) {
      events.push(event)
    }
  })()
  return { events, close: () => { controller.abort() }, done }
}

describe('Historical attempt playback', () => {
  it('cold-reads the verdict and the prior follow-up conversation without waking an Agent', async () => {
    const stored = completedAttempt()
    const logs = sessionLogs()
    logs.events.set(SESSION, [
      turnStartEvent(),
      userMessageEvent('Turn 1 prompt the coach received'),
      assistantMessageEvent('## Overall\nSolid stance.'),
      turnEndEvent(),
      turnStartEvent(),
      userMessageEvent('How do I open more crisply?'),
      assistantMessageEvent('Lead with the number, then the proposal.'),
      turnEndEvent(),
    ])
    const { service, coach } = await mount({ seed: [stored], logs })

    const detail = await service.getAttemptDetail(stored.id)

    expect(detail?.attempt).toEqual(stored)
    expect(detail?.followUps).toEqual([
      { role: 'user', text: 'How do I open more crisply?' },
      { role: 'assistant', text: 'Lead with the number, then the proposal.' },
    ])
    // Playback never needs a live Coach: no create, no resume.
    expect(coach.create).not.toHaveBeenCalled()
    expect(coach.resume).not.toHaveBeenCalled()
    expect(logs.observed).toEqual([SESSION])
    expect(logs.disposals).toBe(1)
  })

  it('reads a historical attempt from any outer host Session, and reports an unknown id as null', async () => {
    const stored = completedAttempt({ parentSessionId: 'outer-a' })
    const logs = sessionLogs()
    logs.events.set(SESSION, [userMessageEvent('Turn 1'), assistantMessageEvent('Review')])
    await mount({ seed: [stored], logs })

    // A different Host context over the same durable records: provenance never restricts reads.
    const other = await mount({ seed: [stored], logs })
    expect((await other.service.getAttemptDetail(stored.id))?.attempt.parentSessionId).toBe('outer-a')
    expect((await other.service.getAttemptDetail(stored.id))?.followUps).toEqual([])
    expect(await other.service.getAttemptDetail('missing')).toBeNull()
  })
})

describe('Follow-up coaching', () => {
  it('resumes the attempt Session lazily, streams short deltas, and counts the follow-up', async () => {
    const stored = completedAttempt()
    const { service, coach, facility } = await mount({ seed: [stored] })
    const stream = openFollowUp(service, stored.id, 'How do I open more crisply?')
    await settle()

    // The first question is what wakes the Session; Turn 1 was never re-created.
    expect(coach.create).not.toHaveBeenCalled()
    expect(coach.resume).toHaveBeenCalledTimes(1)
    const resumed = coach.session(SESSION)
    expect(resumed.resumed).toBe(true)
    expect(resumed.options.sessionId).toBe(SESSION)
    // A resumed Coach keeps the same complete prompt and tool surface.
    expect(resumed.sections).toHaveLength(1)
    expect(resumed.sections[0]).toMatchObject({ name: 'gd-coach', complete: true })
    expect(resumed.runtimeContextSuppressed).toBe(true)
    expect(resumed.restrictions).toEqual([{ allow: [] }])
    const prompt = resumed.followups.at(-1)?.content.map(block => block.text).join('\n') ?? ''
    expect(prompt).toContain('How do I open more crisply?')
    expect(prompt).toMatch(/80 words/u)
    expect(prompt).toMatch(/do not return a json block/u)
    // A follow-up follows the question's language, never the review language.
    expect(prompt).toMatch(/language of the question/iu)
    expect(prompt).not.toMatch(/Write all commentary/iu)

    coach.stream('Lead with the number, ')
    await settle()
    coach.stream('then the proposal.')
    await settle()
    coach.endTurn()
    await settle()

    expect(stream.events.filter(event => event.kind === 'delta').map(event => event.kind === 'delta' ? event.text : ''))
      .toEqual(['Lead with the number, ', 'then the proposal.'])
    const settled = stream.events.at(-1)
    expect(settled?.kind).toBe('settled')
    if (settled?.kind !== 'settled') throw new Error('the follow-up did not settle')
    expect(settled.attempt.followUpCount).toBe(1)
    expect(settled.attempt.lastActiveAt).not.toBe(stored.lastActiveAt)
    expect(settled.attempt.evaluation).toEqual(stored.evaluation)
    expect(facility.records.get(stored.id)?.followUpCount).toBe(1)
    await stream.done
  })

  it('reuses the live handle for a second follow-up instead of resuming again', async () => {
    const stored = completedAttempt()
    const { service, coach } = await mount({ seed: [stored] })
    const first = openFollowUp(service, stored.id, 'First?')
    await settle()
    coach.stream('One.')
    coach.endTurn()
    await settle()
    await first.done

    const second = openFollowUp(service, stored.id, 'Second?')
    await settle()

    expect(coach.resume).toHaveBeenCalledTimes(1)
    expect(coach.sessions).toHaveLength(1)
    expect(coach.session(SESSION).followups).toHaveLength(2)

    coach.stream('Two.')
    coach.endTurn()
    await settle()
    const settled = second.events.at(-1)
    expect(settled?.kind).toBe('settled')
    if (settled?.kind !== 'settled') throw new Error('the second follow-up did not settle')
    expect(settled.attempt.followUpCount).toBe(2)
    await second.done
  })

  it('settles a follow-up whose subscriber left mid-reply and then disposes the released handle', async () => {
    const stored = completedAttempt()
    const { service, coach, facility } = await mount({ seed: [stored] })
    const stream = openFollowUp(service, stored.id, 'Keep going?')
    await settle()
    coach.stream('Part')
    await settle()

    // The reader navigates away mid-reply: delivery stops, the turn does not.
    stream.close()
    await stream.done
    await service.releaseAttemptHandle(stored.id)
    expect(coach.session(SESSION).disposed).toBe(false)

    coach.stream('ial')
    coach.endTurn()
    await settle()

    const settled = facility.records.get(stored.id)
    expect(settled?.followUpCount).toBe(1)
    expect(settled?.lastActiveAt).not.toBe(stored.lastActiveAt)
    expect(settled?.evaluation).toEqual(stored.evaluation)
    // Release was requested while the turn ran, so it lands when the turn ends.
    expect(coach.session(SESSION).disposed).toBe(true)
  })

  it('leaves the Turn 1 verdict untouched when the model appends a trailing json block', async () => {
    const stored = completedAttempt()
    const { service, coach } = await mount({ seed: [stored] })
    const stream = openFollowUp(service, stored.id, 'Anything else?')
    await settle()

    coach.stream('Use the figure.\n\n```json\n{"overallSummary":"A better score"}\n```')
    coach.endTurn()
    await settle()

    const settled = stream.events.at(-1)
    expect(settled?.kind).toBe('settled')
    if (settled?.kind !== 'settled') throw new Error('the follow-up did not settle')
    expect(settled.attempt.evaluation).toEqual(stored.evaluation)
    await stream.done
  })

  it('rejects a concurrent follow-up on the same attempt with a recognisable error', async () => {
    const stored = completedAttempt()
    const { service } = await mount({ seed: [stored] })
    const controller = new AbortController()
    const first = service.sendFollowUp(stored.id, 'First?', controller.signal)[Symbol.asyncIterator]()
    const pending = first.next()
    await settle()

    const second = service.sendFollowUp(stored.id, 'Second?', new AbortController().signal)[Symbol.asyncIterator]()
    await expect(second.next()).rejects.toThrow(ATTEMPT_BUSY)

    controller.abort()
    await expect(pending).resolves.toMatchObject({ done: true })
  })

  it('refuses a follow-up while Turn 1 is still submitting', async () => {
    const stored = completedAttempt({ status: 'submitting', evaluation: undefined })
    const { service } = await mount({ seed: [stored] })

    await expect(service.sendFollowUp(stored.id, 'Too early?', new AbortController().signal)[Symbol.asyncIterator]().next())
      .rejects.toThrow(ATTEMPT_NOT_READY)
  })

  it('disposes the idle handle on release, and defers release of a busy one', async () => {
    const stored = completedAttempt()
    const { service, coach } = await mount({ seed: [stored] })
    const stream = openFollowUp(service, stored.id, 'One more?')
    await settle()

    // Leaving the card mid-reply must not abort the turn; release waits for it.
    await service.releaseAttemptHandle(stored.id)
    expect(coach.session(SESSION).disposed).toBe(false)
    coach.stream('Answer.')
    coach.endTurn()
    await settle()
    await stream.done

    expect(coach.session(SESSION).disposed).toBe(true)
    // A second release has nothing left to dispose.
    await expect(service.releaseAttemptHandle(stored.id)).resolves.toBeUndefined()
  })
})

describe('Personal review note', () => {
  it('stores and clears the note in the storage domain without touching deck YAML', async () => {
    const stored = completedAttempt()
    const logs = sessionLogs()
    logs.events.set(SESSION, [userMessageEvent('Turn 1'), assistantMessageEvent('Review')])
    const { service, workspace, facility } = await mount({ seed: [stored], logs })
    const deckFile = `${workspace.deckDir}/deck.yaml`
    const before = await readFile(deckFile, 'utf8')

    const updated = await service.updateAttemptNote(stored.id, '  Remember: phase the swap.  ')
    expect(updated.userNote).toBe('Remember: phase the swap.')
    expect(facility.records.get(stored.id)?.userNote).toBe('Remember: phase the swap.')
    expect((await service.getAttemptDetail(stored.id))?.attempt.userNote).toBe('Remember: phase the swap.')

    // A blank note clears the field rather than storing whitespace.
    expect((await service.updateAttemptNote(stored.id, '   ')).userNote).toBeUndefined()
    expect(await readFile(deckFile, 'utf8')).toBe(before)
  })

  it('refuses a note past the character limit and keeps the stored one', async () => {
    const stored = completedAttempt({ userNote: 'Kept.' })
    const { service, facility } = await mount({ seed: [stored] })

    await expect(service.updateAttemptNote(stored.id, 'x'.repeat(MAX_ATTEMPT_NOTE_LENGTH + 1)))
      .rejects.toThrow(NOTE_TOO_LONG)
    expect(facility.records.get(stored.id)?.userNote).toBe('Kept.')
    await expect(service.updateAttemptNote('missing', 'note')).rejects.toThrow(/attempt\/unknown/u)
  })
})
