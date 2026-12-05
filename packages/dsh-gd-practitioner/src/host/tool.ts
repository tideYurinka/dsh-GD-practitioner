/**
 * The Agent half of the plugin's shared operations: one action-dispatched
 * `gd_practice` tool whose actions call the very methods the browser view calls
 * through `@Remote`. Nothing is re-implemented here, so a caller cannot get a
 * different deck, excerpt, attempt, or failure reason from the tool than the
 * view gets from the service.
 *
 * Three boundaries are enforced at this layer because the service cannot see
 * who is calling:
 * - a Coach Agent Session may re-read data freely but may update only its own
 *   attempt's note;
 * - reading the decks root from disk is reserved for the outer host Agent, so
 *   no subagent-origin Session may reload decks;
 * - `submitDrillAttempt`, `retryDrillAttempt`, `sendFollowUp`,
 *   `releaseAttemptHandle`, and `deleteDrillAttempt` are user-only, so they are
 *   absent from the action set and unreachable by any Agent.
 *
 * Every attempt a caller receives is also projected to the Agent-facing shape,
 * so the learner's timings never enter an Agent's context in the first place.
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { InferValue, ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'

import {
  attemptDetailForAgent,
  attemptForAgent,
  attemptSummaryForAgent,
  deckOverviewForAgent,
} from './agent-projection.js'
import { GD_PRACTICE_SERVICE, type GdPracticeService } from './service.js'

/** Name the Harness registers this tool under. */
export const GD_PRACTICE_TOOL = 'gd_practice'

/** Every action the tool dispatches, in prompt order; user-only work is absent. */
export const GD_PRACTICE_ACTIONS = [
  'list_decks',
  'reload_decks',
  'get_deck_overview',
  'get_scenario_detail',
  'get_source_excerpt',
  'list_attempts',
  'get_attempt_detail',
  'update_attempt_note',
] as const

/** One action of the shared Agent surface. */
export type GdPracticeAction = typeof GD_PRACTICE_ACTIONS[number]

/** A Coach Session tried to act outside the attempt it is coaching. */
export const ATTEMPT_FORBIDDEN = 'attempt/forbidden'
/** A subagent-origin Session tried an action reserved for the outer host Agent. */
export const ACTION_FORBIDDEN = 'action/forbidden'

/** The `ctx.sessions` facet used to recognise a subagent-origin Session. */
interface SessionStoreLike {
  get(id: string): { readonly header?: { readonly origin?: 'subagent' } } | undefined
}

/** The tool's arguments, after the framework validated them. */
interface GdPracticeArgs {
  action: GdPracticeAction
  deckId?: string
  scenarioId?: string
  sourceId?: string
  attemptId?: string
  note?: string
  limit?: number
}

/** The whole model-facing documentation of the action set. */
const ACTION_DESCRIPTION = 'list_decks -> the deck catalog. '
  + 'reload_decks -> re-read every deck from disk; outer host Agent only. '
  + 'get_deck_overview (deckId) -> one deck with its cards, practice metrics without the learner\'s timings, archived history, and load warnings. '
  + 'get_scenario_detail (deckId, scenarioId) -> one Scenario Card with its Speaking Cards. '
  + 'get_source_excerpt (deckId, sourceId) -> one source catalog entry, at most 2000 characters. '
  + 'list_attempts (deckId, limit?) -> Drill Attempts, newest first, without the learner\'s timings. '
  + 'get_attempt_detail (attemptId) -> one attempt with its stored review and follow-up conversation, without the learner\'s timings. '
  + 'update_attempt_note (attemptId, note) -> the updated attempt; a Coach session may update only the attempt it is coaching.'

/** One argument the chosen action cannot run without. */
function requireArg(value: string | undefined, name: string, action: GdPracticeAction): string {
  if (value === undefined || value === '') {
    throw new Error(`${action} requires '${name}'`)
  }
  return value
}

/** Whether the calling Session was created as a subagent child of another Session. */
function isSubagentSession(ctx: Context, sessionId: string | undefined): boolean {
  if (sessionId === undefined) return false
  const sessions = ctx.get('sessions') as SessionStoreLike | undefined
  return sessions?.get(sessionId)?.header?.origin === 'subagent'
}

/** The canonical output value: every service result is plain JSON by contract. */
type ToolOutput = InferValue<{ type: 'json' }>

/**
 * Run one action against the service, applying the calling Session's authority.
 * @param ctx - context carrying the `gdPractice` service and, when present, `sessions`.
 * @param args - validated arguments.
 * @param exec - the caller's execution identity.
 * @returns the service result, or the failure the view would also receive.
 */
async function runAction(ctx: Context, args: GdPracticeArgs, exec: ToolRunContext): Promise<unknown> {
  const service = ctx.get(GD_PRACTICE_SERVICE) as GdPracticeService | undefined
  if (service === undefined) throw new Error(`${GD_PRACTICE_SERVICE} service is not mounted`)
  const ownAttemptId = exec.agent === undefined ? undefined : service.coachAttemptId(exec.agent.id)

  switch (args.action) {
    case 'list_decks':
      return await service.listDecks(exec.agent?.id)
    case 'reload_decks': {
      // Coaches are subagent-origin Sessions too, but an uncertain service lookup
      // must not open the decks root to them, so both signals deny the action.
      const subagent = isSubagentSession(ctx, exec.agent?.id)
      if (ownAttemptId !== undefined || subagent) {
        throw new Error(`${ACTION_FORBIDDEN}: reload_decks is reserved for the outer host Agent`)
      }
      return await service.reloadDecks(exec.agent?.id)
    }
    case 'get_deck_overview': {
      const overview = await service.getDeckOverview(
        requireArg(args.deckId, 'deckId', args.action),
        exec.agent?.id,
      )
      return overview === null ? null : deckOverviewForAgent(overview)
    }
    case 'get_scenario_detail':
      return await service.getScenarioDetail(
        requireArg(args.deckId, 'deckId', args.action),
        requireArg(args.scenarioId, 'scenarioId', args.action),
        exec.agent?.id,
      )
    case 'get_source_excerpt':
      return await service.getSourceExcerpt(
        requireArg(args.deckId, 'deckId', args.action),
        requireArg(args.sourceId, 'sourceId', args.action),
        exec.agent?.id,
      )
    case 'list_attempts': {
      const deckId = requireArg(args.deckId, 'deckId', args.action)
      const attempts = await service.listAttempts(deckId, args.limit)
      return {
        attempts: attempts.map(attemptSummaryForAgent),
        truncated: attempts.length < service.countAttempts(deckId),
      }
    }
    case 'get_attempt_detail': {
      const detail = await service.getAttemptDetail(requireArg(args.attemptId, 'attemptId', args.action))
      return detail === null ? null : attemptDetailForAgent(detail)
    }
    case 'update_attempt_note': {
      const attemptId = requireArg(args.attemptId, 'attemptId', args.action)
      if (args.note === undefined) {
        throw new Error(`${args.action} requires 'note'; an empty string clears it`)
      }
      if (ownAttemptId !== undefined && ownAttemptId !== attemptId) {
        throw new Error(`${ATTEMPT_FORBIDDEN}: a Coach session may update only its own attempt`)
      }
      return attemptForAgent(await service.updateAttemptNote(attemptId, args.note))
    }
  }
}

/**
 * Register the shared Agent tool on one plugin row.
 * @param ctx - the plugin row's context.
 * @returns the registered definition, for callers that inspect it.
 */
export function registerGdPracticeTool(ctx: Context): ToolDefinition {
  const definition = defineTool({
    name: GD_PRACTICE_TOOL,
    description: 'Read the learner\'s Scenario Decks, source catalog entries, and Drill Attempt history, and update one '
      + 'attempt review note. Start with list_decks to discover deck ids. Submitting, retrying, deleting an attempt, '
      + 'and sending follow-ups are user-only actions in the Scenario Drill view and are not available here.',
    parameters: {
      action: { type: 'string', required: true, enum: GD_PRACTICE_ACTIONS, description: ACTION_DESCRIPTION },
      deckId: { type: 'string', description: 'Deck id from list_decks.' },
      scenarioId: { type: 'string', description: 'Scenario id from get_deck_overview.' },
      sourceId: { type: 'string', description: 'Source catalog id, as a Speaking Card\'s sourceRefs name it.' },
      attemptId: { type: 'string', description: 'Attempt id from list_attempts.' },
      note: { type: 'string', description: 'Review note for the learner, at most 4000 characters; an empty string clears it.' },
      limit: { type: 'integer', description: 'Attempts to return, newest first. Defaults to 20 and never exceeds 200.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{
        type: 'text',
        text: value === null ? 'No matching record.' : JSON.stringify(value),
      }],
    },
    async execute(args: GdPracticeArgs, exec: ToolRunContext): Promise<ToolOutput> {
      return await runAction(ctx, args, exec) as ToolOutput
    },
  })
  ctx.tools.register(definition)
  return definition
}
