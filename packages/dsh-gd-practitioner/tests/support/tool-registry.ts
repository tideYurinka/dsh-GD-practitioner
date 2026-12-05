/**
 * Test support for the tool seam: a `ctx.tools` stand-in that records the
 * definitions a plugin row registers, so a test can inspect the model-facing
 * schema and run the tool body exactly as the registry would.
 */
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'

/** The `ctx.tools` facet the Scenario Drill row registers against. */
export interface RecordingTools {
  register(definition: ToolDefinition): () => void
}

/** One recorded registry plus the calls a test makes against it. */
export interface ToolRegistryRecorder {
  /** The service value to `ctx.provide('tools', ...)`. */
  service: RecordingTools
  /** Definitions by tool name, in registration order. */
  definitions: Map<string, ToolDefinition>
  /** How many times a registered definition was disposed. */
  disposals: number
}

/** Create the recorder. */
export function recordingTools(): ToolRegistryRecorder {
  const definitions = new Map<string, ToolDefinition>()
  const recorder: ToolRegistryRecorder = {
    service: {
      register(definition: ToolDefinition): () => void {
        definitions.set(definition.name, definition)
        return () => {
          recorder.disposals += 1
          definitions.delete(definition.name)
        }
      },
    },
    definitions,
    disposals: 0,
  }
  return recorder
}

/** One recorded tool, or a failure naming what is missing. */
export function definitionOf(recorder: ToolRegistryRecorder, name: string): ToolDefinition {
  const definition = recorder.definitions.get(name)
  if (definition === undefined) throw new Error(`tool '${name}' was not registered`)
  return definition
}

/** The caller identity a tool body receives. */
export interface CallerLike {
  /** Session id of the Agent on whose behalf the call runs. */
  readonly id: string
}

/**
 * Run one recorded tool body as the registry would.
 * @param definition - the registered definition.
 * @param args - raw model arguments, validated exactly like a live call.
 * @param caller - the Agent calling, or `undefined` for a non-Agent caller.
 * @returns the canonical value, or the error the registry would report.
 */
export async function callTool(
  definition: ToolDefinition,
  args: unknown,
  caller?: CallerLike,
): Promise<unknown> {
  const controller = new AbortController()
  const exec = {
    ...caller === undefined ? {} : { agent: caller },
    signal: controller.signal,
    arguments: args,
    name: definition.name,
    callId: 'call-1',
    rootCallId: 'call-1',
    token: Symbol('call-1'),
    deferContext: () => {},
    concludeTurn: () => {},
  } as unknown as ToolRunContext
  return await definition.execute(args, exec)
}
