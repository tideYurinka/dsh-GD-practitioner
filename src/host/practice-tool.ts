/**
 * The single `gd_practice` Agent tool. Every action delegates to a
 * `GdPracticeService` operation, and the browser reaches that same service
 * through `@Remote`, so both faces read and change one implementation.
 *
 * The action enum is the whole authorization surface: Drill Attempt submission,
 * retries, follow-ups, handle release, and deletion stay User-only and are not
 * names this tool can dispatch.
 */
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { ATTEMPT_LIST_LIMIT, coachAttemptOf } from '../attempt/model'
import type { GdPracticeService } from './service'

export const GD_PRACTICE_TOOL_NAME = 'gd_practice'

/** Read and note operations the tool dispatches, in model-facing order. */
export const PRACTICE_TOOL_ACTIONS = [
  'list_decks',
  'reload_decks',
  'get_deck_overview',
  'get_scenario_detail',
  'get_source_excerpt',
  'list_attempts',
  'get_attempt_detail',
  'update_attempt_note',
] as const

export type PracticeToolAction = typeof PRACTICE_TOOL_ACTIONS[number]

/** Largest attempt page the tool returns; the model asks for fewer, never more. */
export const PRACTICE_TOOL_MAX_ATTEMPT_LIMIT = 50

/** Lossless JSON payload every action returns; the registry re-validates it. */
type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

/** One tool result: the dispatched action and its bounded payload. */
interface PracticeToolResult {
  action: PracticeToolAction
  data: Json
}

const DESCRIPTIONS: Record<PracticeToolAction, string> = {
  list_decks: 'List the Scenario Decks available under the decks root.',
  reload_decks: 'Re-read every Scenario Deck from disk (outer host Agents only).',
  get_deck_overview: "Read one deck's stages, scenario summaries, and load warnings.",
  get_scenario_detail: 'Read one Scenario Card with its background, turns, and Speaking Cards.',
  get_source_excerpt: 'Read one source catalog entry and the Exam Outline evidence that cites it.',
  list_attempts: "List one deck's recent Drill Attempts, newest first.",
  get_attempt_detail: 'Read one Drill Attempt with its stored evaluation and follow-up history.',
  update_attempt_note: 'Replace the personal review note of one Drill Attempt; a Coach Agent may only write its own.',
}

/**
 * Build the tool bound to one service instance.
 *
 * @param service - the Host service that also backs the browser Remote calls.
 * @returns the tool definition to register globally.
 */
export function createPracticeTool(service: GdPracticeService): ToolDefinition {
  return defineTool({
    name: GD_PRACTICE_TOOL_NAME,
    description: [
      'Browse Group Discussion Scenario Decks and Drill Attempt history, read a source excerpt,',
      'and update one attempt\u2019s personal review note.',
      'Never submits, retries, or deletes an attempt; those stay user-only.',
    ].join(' '),
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: [...PRACTICE_TOOL_ACTIONS],
        description: [
          'Operation to run.',
          ...PRACTICE_TOOL_ACTIONS.map(candidate => `${candidate}: ${DESCRIPTIONS[candidate]}`),
        ].join(' '),
      },
      deckId: {
        type: 'string',
        description: 'Deck directory id. Required by get_deck_overview, get_scenario_detail, get_source_excerpt, and list_attempts.',
      },
      scenarioId: {
        type: 'string',
        description: 'Scenario id inside that deck. Required by get_scenario_detail.',
      },
      sourceId: {
        type: 'string',
        description: 'Source catalog id inside that deck. Required by get_source_excerpt.',
      },
      attemptId: {
        type: 'string',
        description: 'Drill Attempt id. Required by get_attempt_detail and update_attempt_note.',
      },
      note: {
        type: 'string',
        description: 'New review note body, 4000 characters at most; an empty string clears it. Required by update_attempt_note.',
      },
      limit: {
        type: 'integer',
        description: `Attempts to return for list_attempts, 1-${PRACTICE_TOOL_MAX_ATTEMPT_LIMIT}. Defaults to ${ATTEMPT_LIST_LIMIT}.`,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', required: true, enum: [...PRACTICE_TOOL_ACTIONS] },
          data: { type: 'json', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value.data, null, 2) }],
    },
    async execute(args, exec) {
      const signal = exec.signal
      const identifier = (value: string | undefined, name: string): string => requireIdentifier(value, name, args.action)
      switch (args.action) {
        case 'list_decks':
          return jsonResult(args.action, await service.listDecks(signal))
        case 'reload_decks':
          // Reloading replaces the scan every other caller reads, so it stays
          // with the outer host Agent: a subagent-origin Session (the Coach, or
          // any delegated helper) must not reset the deck under the drill.
          if (exec.agent?.session.header?.origin === 'subagent') {
            throw new RemoteError(
              'gd-practice/action-forbidden',
              'reload_decks is reserved for the outer host Agent',
              { action: args.action },
            )
          }
          return jsonResult(args.action, await service.reloadDecks(signal))
        case 'get_deck_overview':
          return jsonResult(args.action, await service.getDeckOverview(identifier(args.deckId, 'deckId'), signal))
        case 'get_scenario_detail':
          return jsonResult(args.action, await service.getScenarioDetail(
            identifier(args.deckId, 'deckId'),
            identifier(args.scenarioId, 'scenarioId'),
            signal,
          ))
        case 'get_source_excerpt':
          return jsonResult(args.action, await service.getSourceExcerpt(
            identifier(args.deckId, 'deckId'),
            identifier(args.sourceId, 'sourceId'),
            signal,
          ))
        case 'list_attempts': {
          const limit = attemptLimit(args.limit)
          // One row past the page proves whether anything was cut.
          const page = await service.listAttempts({ deckId: identifier(args.deckId, 'deckId'), limit: limit + 1 }, signal)
          const attempts = page.attempts.slice(0, limit)
          return jsonResult(args.action, {
            attempts: coachCaller(exec) ? attempts.map(coachAttemptOf) : attempts,
            truncated: page.attempts.length > limit,
          })
        }
        case 'get_attempt_detail': {
          const detail = await service.getAttemptDetail(identifier(args.attemptId, 'attemptId'), signal)
          // A Coach Agent reads the same detail without the timing metrics.
          return jsonResult(args.action, coachCaller(exec)
            ? { attempt: coachAttemptOf(detail.attempt), followUps: detail.followUps }
            : detail)
        }
        case 'update_attempt_note':
          return jsonResult(args.action, await service.writeAttemptNote(
            exec.agent,
            identifier(args.attemptId, 'attemptId'),
            requireNote(args.note, args.action),
            signal,
          ))
      }
    },
  })
}

/** Detach one service result into lossless JSON: dropped optionals stay dropped. */
function jsonResult(action: PracticeToolAction, data: unknown): PracticeToolResult {
  return { action, data: JSON.parse(JSON.stringify(data)) as Json }
}

/** A subagent-origin Session is a Coach Agent, whose attempt views carry no timing metrics. */
function coachCaller(exec: { readonly agent?: Agent | undefined }): boolean {
  return exec.agent?.session.header?.origin === 'subagent'
}

/**
 * Read one action-scoped identifier, failing with the parameter the model left
 * out rather than a downstream "not found".
 */function requireIdentifier(value: string | undefined, name: string, action: string): string {
  if (value === undefined || value === '') {
    throw new Error(`gd_practice: action "${action}" requires parameter "${name}"`)
  }
  return value
}

/** Read the note body; an empty note clears the field, so only absence is an error. */
function requireNote(value: string | undefined, action: string): string {
  if (value === undefined) throw new Error(`gd_practice: action "${action}" requires parameter "note"`)
  return value
}

/** Read the bounded attempt page size, defaulting to the browser's page size. */
function attemptLimit(value: number | undefined): number {
  if (value === undefined) return ATTEMPT_LIST_LIMIT
  if (!Number.isInteger(value) || value < 1 || value > PRACTICE_TOOL_MAX_ATTEMPT_LIMIT) {
    throw new Error(
      `gd_practice: limit must be an integer from 1 to ${PRACTICE_TOOL_MAX_ATTEMPT_LIMIT}`,
    )
  }
  return value
}
