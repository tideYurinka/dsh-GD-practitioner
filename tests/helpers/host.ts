/**
 * Host-seam harness: the real `GdPracticeService`, real YAML, real Zod, the
 * real JSON-backed `storageDomain`, and a scripted Agent factory standing in
 * for the model provider.
 */
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { emitAgentEvent, type AgentFactory } from '@deepseek-ai/dsh-agent'
import type { Agent, CreateAgentOptions } from '@deepseek-ai/dsh-agent'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import { LlmAttemptId } from '@deepseek-ai/dsh-llm'
import { Session, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import type { PromptSection } from '@deepseek-ai/dsh-system-prompt'
import type { ToolRestriction } from '@deepseek-ai/dsh-tools'
import { TypertRegistry } from '@deepseek-ai/dsh-typert-registry'
import { join } from 'node:path'
import { ConfigSchema, type Config } from '../../src/config'
import { apply } from '../../src/index'
import { createWorkspace, type TestWorkspace } from './workspace'

/** One Coach Agent turn the harness still has to drive. */
interface PendingTurn {
  readonly agent: Agent
  readonly prompt: string
}

export class CoachHarness {
  readonly creates: CreateAgentOptions[] = []
  readonly agents: Agent[] = []
  readonly prompts: string[] = []
  readonly sections: PromptSection[] = []
  readonly restrictions: ToolRestriction[] = []
  readonly disposed: Agent[] = []
  suppressions = 0
  /** When true a new prompt is answered by an empty completed turn. */
  autoReply = false
  private pending: PendingTurn | undefined
  private readonly waiters: Array<(prompt: string) => void> = []

  readonly factory: AgentFactory = {
    createAgent: async (_ownerCtx, options) => {
      this.creates.push(options)
      const agentCtx = this.root.extend()
      const session = Session.create(options.sessionId)
      const agent = this.stubAgent(agentCtx, session)
      this.agents.push(agent)
      await options.setup?.(agentCtx, agent)
      if (this.autoReply) queueMicrotask(() => { this.finish() })
      return {
        agent,
        dispose: async () => { this.disposed.push(agent) },
      }
    },
    resume: async () => { throw new Error('resume is not used by this ticket') },
  }

  private constructor(private readonly root: Context) {}

  static attach(ctx: Context): CoachHarness {
    const harness = new CoachHarness(ctx)
    return harness
  }

  /** Wait until one Coach Agent turn is waiting for the harness. */
  async whenPrompted(): Promise<string> {
    if (this.pending !== undefined) return this.pending.prompt
    return new Promise<string>(resolve => { this.waiters.push(resolve) })
  }

  /** Publish one assistant text delta for the pending turn. */
  chunks(text: string): void {
    const agent = this.requirePending().agent
    emitAgentEvent(this.root, agent, 'agent/assistant-stream', {
      frame: {
        type: 'chunk',
        attemptId: LlmAttemptId('coach-attempt'),
        revision: 1,
        index: 0,
        time: Date.now(),
        chunk: { type: 'text-delta', index: 0, text },
      },
    })
  }

  /** Close the pending Coach Agent turn; `reason` selects the turn-end variant. */
  finish(reason: 'completed' | 'error' = 'completed'): void {
    const agent = this.requirePending().agent
    const session = agent.session
    const data = reason === 'completed'
      ? { turn: 1, reason: { kind: 'completed' as const } }
      : { turn: 1, reason: { kind: 'error' as const, error: { message: 'scripted failure', code: 'UNKNOWN' } } }
    this.root.emit('session/event', session, {
      type: 'turn/end',
      seq: SessionSeq(session.seq + 1),
      time: Date.now(),
      data,
    })
    this.pending = undefined
  }

  /** Publish `agent/error` for the pending turn. */
  failTurn(): void {
    const agent = this.requirePending().agent
    this.root.emit('agent/error', { agent, turn: 1, step: 1, error: new Error('scripted coach failure') })
    this.pending = undefined
  }

  private stubAgent(agentCtx: Context, session: Session): Agent {
    const handle: Partial<Agent> = {
      id: session.id,
      options: {},
      session,
      ctx: agentCtx,
      status: 'idle',
      followup: (message) => {
        const text = message.content
          .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
          .map(block => block.text)
          .join('')
        this.prompts.push(text)
        this.pending = { agent: handle as Agent, prompt: text }
        const pending = this.waiters.splice(0)
        for (const resolve of pending) resolve(text)
      },
      send: () => {},
      steer: () => ({ outcome: Promise.resolve({ status: 'rejected' as const }) }),
      inject: () => {},
      cancel: () => {},
      whenIdle: () => Promise.resolve(),
    }
    return handle as Agent
  }

  private requirePending(): PendingTurn {
    if (this.pending === undefined) throw new Error('no Coach Agent turn is pending')
    return this.pending
  }
}

export interface HostHarness {
  readonly ctx: Context
  readonly workspace: TestWorkspace
  readonly coach: CoachHarness
  readonly service: Context['gdPractice']
  cleanup(): Promise<void>
}

export interface HostOptions {
  config?: Partial<Config>
  /** Provide an outer Agent so model inheritance can be asserted. */
  parent?: Agent
  /** Provide `agentDefaultModel` for the fallback route. */
  defaultModel?: { provider: string; model: string }
  /** Reuse an existing workspace, e.g. to reopen the same `storageDomain` medium. */
  workspace?: TestWorkspace
  /** Leave the workspace on disk after cleanup so another Host can reopen it. */
  keepWorkspace?: boolean
}

/**
 * Mount the plugin over the synthetic deck fixture.
 *
 * @param options - config overrides and optional outer ports.
 * @returns the live context, scripted Coach harness, and cleanup hook.
 */
export async function createHost(options: HostOptions = {}): Promise<HostHarness> {
  const workspace = options.workspace ?? await createWorkspace()
  const ctx = new Context()
  new LocalFileSystem(ctx, { cwd: workspace.root, diffBasisMaxBytes: 10 * 1024 * 1024 })
  new TypertRegistry(ctx)
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root: join(workspace.root, '.storage') })
  await ctx.plugin(StorageDomain, { backend: 'json' })
  await ctx.plugin(AgentRegistry)

  const coach = CoachHarness.attach(ctx)
  ctx.agents.setFactory(coach.factory)
  ctx.provide('systemPrompt', {
    section: (section: PromptSection) => { coach.sections.push(section); return () => {} },
    suppressRuntimeContext: () => { coach.suppressions += 1; return () => {} },
  } as never)
  ctx.provide('tools', {
    // Mirror `dsh-tools`: every restricted name must be a registered global
    // tool, and this plugin registers none, so an unknown name rejects setup.
    restrict: (filter: ToolRestriction) => {
      const unknown = [...filter.allow ?? [], ...filter.deny ?? []]
      if (unknown.length > 0) {
        throw new Error(`tools.restrict() names unknown global tool ${unknown.map(name => `"${name}"`).join(', ')}`)
      }
      coach.restrictions.push(filter)
      return () => {}
    },
  } as never)
  if (options.defaultModel !== undefined) {
    ctx.provide('agentDefaultModel', { currentSelection: () => options.defaultModel } as never)
  }
  if (options.parent !== undefined) ctx.agents.enter(options.parent, undefined)

  apply(ctx, ConfigSchema.parse({ decksRoot: workspace.decksRoot, ...options.config }))
  await ctx.gdPractice.ready

  return {
    ctx,
    workspace,
    coach,
    service: ctx.gdPractice,
    cleanup: async () => {
      await ctx.fiber.dispose()
      if (options.keepWorkspace !== true) await workspace.cleanup()
    },
  }
}

/**
 * Build a live outer Agent whose request header carries a model route.
 *
 * @param options - session id, stored agent options, and the request header config.
 * @returns a stub Agent registrable in the real registry.
 */
export function outerAgent(options: {
  id: string
  agentOptions?: Agent['options']
  request?: { provider: string; model: string; reasoningEffort?: string }
}): Agent {
  const id = SessionId(options.id)
  const session = {
    id,
    requestHeader: () => options.request === undefined
      ? undefined
      : { config: { ...options.request, reasoningEffort: options.request.reasoningEffort } },
  }
  return {
    id,
    options: options.agentOptions ?? {},
    session,
    ctx: new Context(),
    status: 'idle',
  } as unknown as Agent
}
