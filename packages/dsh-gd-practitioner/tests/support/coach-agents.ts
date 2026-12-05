/**
 * Test support for the Coach Agent seam: a scripted `ctx.agents` that hands back
 * a real agent-scoped Cordis context, so the runner's own event subscriptions
 * and the streamed review run against the same dispatch path as in the Host.
 */
import { Context } from '@deepseek-ai/cordis'
import { vi } from 'vitest'
import type { Mock } from 'vitest'

import type {
  CoachAgentHandle,
  CoachAgentOptions,
  CoachAgents,
  CoachCreateOptions,
  CoachSetupContext,
  CoachUserMessage,
} from '../../src/host/attempt-runner.js'

/** One composed Coach Session as the harness recorded it. */
export interface ScriptedCoachSession {
  options: CoachCreateOptions
  /** True when the runner woke this Session instead of creating it. */
  resumed: boolean
  /** Prompt messages the runner sent into this Session. */
  followups: CoachUserMessage[]
  /** System sections the runner registered. */
  sections: Array<{ name: string; order: number; text: string; complete?: boolean }>
  /** Tool restrictions the runner registered. */
  restrictions: Array<{ allow?: readonly string[]; deny?: readonly string[] }>
  /** Whether the runner suppressed model-facing runtime context. */
  runtimeContextSuppressed: boolean
  /** Whether the runner disposed its handle. */
  disposed: boolean
  /** How many times the scope released the registrations above. */
  released: number
}

/** A scripted `ctx.agents` plus the controls one test drives. */
export interface ScriptedCoach {
  agents: CoachAgents
  sessions: ScriptedCoachSession[]
  create: Mock<CoachAgents['create']>
  resume: Mock<CoachAgents['resume']>
  /** The Session created for one attempt, or the most recent one. */
  session(sessionId?: string): ScriptedCoachSession
  /** Stream one text delta on a Coach Session. */
  stream(text: string, sessionId?: string): void
  /** Close one Coach Session's turn with a real `turn/end` reason. */
  endTurn(reason?: { kind: string; error?: { message: string } }, sessionId?: string): void
}

/**
 * Build the scripted registry.
 * @param options - tool names the plugin row has registered as callable, and the
 * live per-Session routes the runner may inherit.
 */
export function scriptedCoach(options: {
  tools?: readonly string[]
  liveSessions?: Record<string, CoachAgentOptions>
} = {}): ScriptedCoach {
  const sessions: ScriptedCoachSession[] = []
  const contexts = new Map<string, Context>()
  const tools = new Set(options.tools ?? [])

  /** Cordis types only the events a plugin declared; the harness emits the Host's names anyway. */
  const emit = (ctx: Context, name: string, ...args: unknown[]): void => {
    (ctx as unknown as { emit(event: string, ...values: unknown[]): void }).emit(name, ...args)
  }

  /** Record one composed Session and hand back the handle the runner would own. */
  const begin = (
    sessionId: string,
    options: CoachCreateOptions | { resumeSessionId: string },
    resumed: boolean,
  ): { handle: CoachAgentHandle; setupContext: CoachSetupContext } => {
    const released: Array<() => void> = []
    const section: ScriptedCoachSession = {
      options: { ...options, sessionId } as CoachCreateOptions,
      resumed,
      followups: [],
      sections: [],
      restrictions: [],
      runtimeContextSuppressed: false,
      disposed: false,
      released: 0,
    }
    sessions.push(section)
    const agentCtx = new Context()
    contexts.set(sessionId, agentCtx)
    const setupContext: CoachSetupContext = {
      systemPrompt: {
        section: (registered) => {
          section.sections.push(registered)
          return () => {}
        },
        suppressRuntimeContext: () => {
          section.runtimeContextSuppressed = true
          return () => {}
        },
      },
      tools: {
        get: name => tools.has(name) ? { name } : undefined,
        restrict: (filter) => {
          section.restrictions.push(filter)
          return () => {}
        },
      },
      // The real agent scope disposes these when the scope unwinds.
      effect: (effect) => {
        const dispose = effect()
        const release = (): void => {
          section.released += 1
          dispose()
        }
        released.push(release)
        return release
      },
    }
    const handle: CoachAgentHandle = {
      agent: {
        id: sessionId,
        ctx: agentCtx as unknown as CoachAgentHandle['agent']['ctx'],
        followup: (message) => { section.followups.push(message) },
      },
      dispose: async () => {
        section.disposed = true
        for (const release of released) release()
        await agentCtx.fiber.dispose()
      },
    }
    return { handle, setupContext }
  }

  const create = vi.fn<CoachAgents['create']>(async (createOptions) => {
    const { handle, setupContext } = begin(createOptions.sessionId, createOptions, false)
    await createOptions.setup?.(setupContext, handle.agent)
    return handle
  })
  const resume = vi.fn<CoachAgents['resume']>(async (resumeOptions) => {
    const { handle, setupContext } = begin(resumeOptions.resumeSessionId, resumeOptions, true)
    await resumeOptions.setup?.(setupContext, handle.agent)
    return handle
  })

  const sorted = (): ScriptedCoachSession[] => sessions
  const pick = (sessionId?: string): ScriptedCoachSession => {
    const chosen = sessionId === undefined
      ? sorted().at(-1)
      : sorted().find(candidate => candidate.options.sessionId === sessionId)
    if (chosen === undefined) throw new Error('no Coach Session was created')
    return chosen
  }

  const coach: ScriptedCoach = {
    create,
    resume,
    agents: {
      create,
      resume,
      get: sessionId => {
        const live = options.liveSessions?.[sessionId]
        return live === undefined ? undefined : { options: live }
      },
    },
    sessions,
    session: pick,
    stream(text, sessionId) {
      const chosen = pick(sessionId)
      const ctx = contexts.get(chosen.options.sessionId)
      if (ctx === undefined) throw new Error('Coach Session context is gone')
      emit(ctx, 'agent/assistant-stream', {
        agent: { id: chosen.options.sessionId },
        frame: { type: 'chunk', chunk: { type: 'text-delta', text } },
      })
    },
    endTurn(reason = { kind: 'completed' }, sessionId) {
      const chosen = pick(sessionId)
      const ctx = contexts.get(chosen.options.sessionId)
      if (ctx === undefined) throw new Error('Coach Session context is gone')
      emit(ctx, 'session/event', { id: chosen.options.sessionId }, {
        type: 'turn/end',
        data: { turn: 1, reason },
      })
    },
  }
  return coach
}
