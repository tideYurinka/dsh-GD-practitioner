/**
 * Host-seam harness: the real `GdPracticeService`, real YAML, real Zod, the
 * real JSON-backed `storageDomain`, and a scripted Agent factory standing in
 * for the model provider.
 */
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { emitAgentEvent, type AgentFactory } from '@deepseek-ai/dsh-agent'
import type { Agent, CreateAgentOptions, ResumeAgentOptions } from '@deepseek-ai/dsh-agent'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import { LlmAttemptId } from '@deepseek-ai/dsh-llm'
import { Session, SessionId, SessionSeq, SESSION_FORMAT_VERSION, type SessionHeader } from '@deepseek-ai/dsh-session'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import type { PromptSection } from '@deepseek-ai/dsh-system-prompt'
import { createScope, type Scope } from '@deepseek-ai/dsh-scope'
import Tools, { defineTool } from '@deepseek-ai/dsh-tools'
import { TypertRegistry } from '@deepseek-ai/dsh-typert-registry'
import { join } from 'node:path'
import { ConfigSchema, type Config } from '../../src/config'
import { apply } from '../../src/index'
import { createWorkspace, type TestWorkspace } from './workspace'

/**
 * Global tool the Coach allowlist has to hide. It exists only so a test can
 * observe the restriction through the real registry instead of a recorded
 * filter: a Coach sees `gd_practice` and not this one.
 */
export const PROBE_TOOL_NAME = 'gd_test_probe'

const probeTool = defineTool({
  name: PROBE_TOOL_NAME,
  description: 'Harness-only probe: a global tool the Coach surface must not see.',
  parameters: {},
  output: {
    schema: { type: 'object', additionalProperties: true },
    render: () => [],
  },
  async execute() { return {} },
})

/**
 * Build a stub Session whose header carries the creation metadata a real agent
 * factory persists, so checks that read `session.header` see the same facts.
 *
 * @param id - session identity.
 * @param meta - creation metadata; a resumed Coach Session keeps its subagent origin.
 * @returns the detached stub Session.
 */
function stubSession(
  id: SessionId,
  meta: { readonly origin?: 'subagent'; readonly cwd?: string; readonly parentSession?: SessionId } | undefined,
): Session {
  const header: SessionHeader = {
    version: SESSION_FORMAT_VERSION,
    id,
    createdAt: Date.now(),
    isSeeded: false,
    ...meta?.cwd === undefined ? {} : { cwd: meta.cwd },
    ...meta?.parentSession === undefined ? {} : { parentSession: meta.parentSession },
    ...meta?.origin === undefined ? {} : { origin: meta.origin },
  }
  return Session.create(id, undefined, header)
}

/** One Coach Agent turn the harness still has to drive. */
interface PendingTurn {
  readonly agent: Agent
  readonly prompt: string
  readonly sessionId: string
  readonly turn: number
  text: string
}

/** Minimal persisted-log stand-in for `ctx.sessionPersistence` reads. */
export class SessionLogs {
  private readonly logs = new Map<string, Array<Record<string, unknown>>>()
  private readonly turns = new Map<string, number>()
  private readonly seqs = new Map<string, number>()

  /** Append one synthetic event to a session's durable log. */
  append(sessionId: string, type: string, data: unknown): void {
    const seq = (this.seqs.get(sessionId) ?? 0) + 1
    this.seqs.set(sessionId, seq)
    const log = this.logs.get(sessionId)
    const event = { type, seq, time: Date.now(), data }
    if (log === undefined) this.logs.set(sessionId, [event])
    else log.push(event)
  }

  /** Open a new turn on one session and return its number. */
  beginTurn(sessionId: string): number {
    const turn = (this.turns.get(sessionId) ?? 0) + 1
    this.turns.set(sessionId, turn)
    this.append(sessionId, 'turn/start', { turn })
    return turn
  }

  /** Close one turn with the assistant text the scripted model produced. */
  endTurn(sessionId: string, turn: number, text: string): void {
    if (text !== '') {
      this.append(sessionId, 'assistant/message', {
        turn,
        step: 1,
        message: { role: 'assistant', content: [{ type: 'text', text }] },
        stream: [],
      })
    }
    this.append(sessionId, 'turn/end', { turn, reason: { kind: 'completed' } })
  }

  /** Seed one complete follow-up exchange, as a resumed Session would store it. */
  seedFollowUp(sessionId: string, question: string, answer: string): void {
    const turn = this.beginTurn(sessionId)
    this.append(sessionId, 'user/message', {
      role: 'user',
      content: [{ type: 'text', text: question }],
      source: { kind: 'user' },
    })
    this.endTurn(sessionId, turn, answer)
  }

  /** Read the current log of one session. */
  events(sessionId: string): readonly Record<string, unknown>[] | undefined {
    const log = this.logs.get(sessionId)
    return log === undefined ? undefined : [...log]
  }

  /** The service object the Host reads through `ctx.get('sessionPersistence')`. */
  readonly service = {
    open: async (id: unknown): Promise<{
      read: () => Promise<{ events: readonly Record<string, unknown>[] }>
      close: () => Promise<void>
    }> => {
      const log = this.logs.get(String(id))
      if (log === undefined) throw new Error(`session "${String(id)}" is not stored`)
      return {
        read: async () => ({ events: [...log] }),
        close: async () => {},
      }
    },
  }
}

export class CoachHarness {
  readonly creates: CreateAgentOptions[] = []
  readonly agents: Agent[] = []
  readonly prompts: string[] = []
  readonly sections: PromptSection[] = []
  readonly disposed: Agent[] = []
  readonly resumes: ResumeAgentOptions[] = []
  /** Native Session logs the Host cold-reads through `ctx.get('sessionPersistence')`. */
  readonly sessions = new SessionLogs()
  suppressions = 0
  /** When true a new prompt is answered by an empty completed turn. */
  autoReply = false
  /**
   * Mints the agent-scoped context each Coach runs in, supplied by the Host
   * harness so the real tool registry can restrict that scope.
   */
  mintScope: ((key: object) => Scope) | undefined
  private pending: PendingTurn | undefined
  private readonly waiters: Array<(prompt: string) => void> = []

  readonly factory: AgentFactory = {
    createAgent: async (_ownerCtx, options) => {
      this.creates.push(options)
      const session = stubSession(options.sessionId, options.meta)
      const agent = this.stubAgent(session)
      const scope = this.enterScope(agent)
      await options.setup?.(scope.ctx, agent)
      if (this.autoReply) queueMicrotask(() => { this.finish() })
      return {
        agent,
        dispose: async () => {
          this.disposed.push(agent)
          await scope.dispose()
        },
      }
    },
    resume: async (_ownerCtx, options) => {
      this.resumes.push(options)
      // Only this plugin resumes Coach Sessions, whose durable header keeps the
      // subagent origin the creating factory stamped.
      const session = stubSession(options.resumeSessionId, { origin: 'subagent' })
      const agent = this.stubAgent(session)
      const scope = this.enterScope(agent)
      await options.setup?.(scope.ctx, agent)
      return {
        agent,
        dispose: async () => {
          this.disposed.push(agent)
          await scope.dispose()
        },
      }
    },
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
    const pending = this.requirePending()
    pending.text += text
    emitAgentEvent(this.root, pending.agent, 'agent/assistant-stream', {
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
    const pending = this.requirePending()
    const session = pending.agent.session
    if (reason === 'completed') this.sessions.endTurn(pending.sessionId, pending.turn, pending.text)
    else this.sessions.append(pending.sessionId, 'turn/end', {
      turn: pending.turn,
      reason: { kind: 'error', error: { message: 'scripted failure', code: 'UNKNOWN' } },
    })
    const data = reason === 'completed'
      ? { turn: pending.turn, reason: { kind: 'completed' as const } }
      : {
        turn: pending.turn,
        reason: { kind: 'error' as const, error: { message: 'scripted failure', code: 'UNKNOWN' } },
      }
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
    const pending = this.requirePending()
    this.sessions.append(pending.sessionId, 'turn/end', {
      turn: pending.turn,
      reason: { kind: 'error', error: { message: 'scripted coach failure', code: 'UNKNOWN' } },
    })
    this.root.emit('agent/error', {
      agent: pending.agent,
      turn: pending.turn,
      step: 1,
      error: new Error('scripted coach failure'),
    })
    this.pending = undefined
  }

  /** Publish the agent in its own scope, keyed by the agent, as the loop does. */
  private enterScope(agent: Agent): Scope {
    const mint = this.mintScope
    if (mint === undefined) throw new Error('the harness scope host is not mounted')
    const scope = mint(agent)
    ;(agent as { ctx: Context }).ctx = scope.ctx
    this.agents.push(agent)
    return scope
  }

  private stubAgent(session: Session): Agent {
    const handle: Partial<Agent> = {
      id: session.id,
      options: {},
      session,
      status: 'idle',
      followup: (message) => {
        const text = message.content
          .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
          .map(block => block.text)
          .join('')
        const sessionId = session.id
        const turn = this.sessions.beginTurn(sessionId)
        this.sessions.append(sessionId, 'user/message', {
          role: 'user',
          content: message.content,
          source: message.source,
        })
        this.prompts.push(text)
        this.pending = { agent: handle as Agent, prompt: text, sessionId, turn, text: '' }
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
  ctx.provide('sessionPersistence', coach.sessions.service as never)
  ctx.provide('systemPrompt', {
    section: (section: PromptSection) => { coach.sections.push(section); return () => {} },
    suppressRuntimeContext: () => { coach.suppressions += 1; return () => {} },
    // The registry publishes its schema projection through this seam.
    tools: () => () => {},
  } as never)
  // The real registry: argument validation, agent attribution, and output
  // validation all run here, exactly as they do in a booted Host.
  await ctx.plugin(Tools)
  // Agent scopes are minted under a fiber that injects the services an agent
  // context reaches, mirroring the loop's own plugin.
  let mint: ((key: object) => Scope) | undefined
  await ctx.plugin({
    name: 'harness-agent-scopes',
    inject: ['tools', 'systemPrompt'],
    apply(hostCtx: Context) { mint = key => createScope(hostCtx, key) },
  })
  if (mint === undefined) throw new Error('the harness scope host did not mount')
  coach.mintScope = mint
  ctx.tools.register(probeTool)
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
