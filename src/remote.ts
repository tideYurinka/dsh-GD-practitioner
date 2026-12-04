/**
 * The Remote contract between the Host `GdPracticeService` and the browser
 * view. One spec produces both faces' descriptors through the protocol's
 * public factory, so the decorated Host methods and the mounted Client
 * contribution stay aligned.
 */
import { z } from 'zod'
import type {
  RemoteResult,
  RemoteStreamHandle,
  TypertRemoteCodecSpec,
  TypertRemoteContribution,
  TypertRemoteParameterSpec,
  TypertRemoteMethodSpec,
  TypertRemoteSpec,
} from '@deepseek-ai/dsh-typert-protocol'
import { createTypertRemoteInfo } from '@deepseek-ai/dsh-typert-protocol/remote-info'
import {
  AttemptDetailSchema,
  AttemptListSchema,
  AttemptStreamEventSchema,
  DrillAttemptSchema,
  FollowUpStreamEventSchema,
  ListAttemptsSchema,
  StoreEventSchema,
  SubmitDrillAttemptSchema,
  type AttemptDetail,
  type AttemptList,
  type AttemptStreamEvent,
  type DrillAttempt,
  type FollowUpStreamEvent,
  type ListAttempts,
  type StoreEvent,
  type SubmitDrillAttempt,
} from './attempt/model'
import {
  DeckListSchema,
  DeckOverviewSchema,
  ScenarioDetailSchema,
  SourceExcerptSchema,
  type DeckList,
  type DeckOverview,
  type ScenarioDetail,
  type SourceExcerpt,
} from './deck/view'
import { DrillPreferencesSchema, type DrillPreferences } from './settings'

export const GD_PRACTICE_PACKAGE = '@local/dsh-gd-practitioner'
export const GD_PRACTICE_NAMESPACE = 'gdPractice'

const DECK_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/

/** Mounted Client namespace for `ctx.remote.gdPractice`. */
export interface GdPracticeNamespace {
  getPreferences(signal?: AbortSignal): Promise<RemoteResult<DrillPreferences>>
  listDecks(signal?: AbortSignal): Promise<RemoteResult<DeckList>>
  reloadDecks(signal?: AbortSignal): Promise<RemoteResult<DeckList>>
  getDeckOverview(deckId: string, signal?: AbortSignal): Promise<RemoteResult<DeckOverview>>
  getScenarioDetail(deckId: string, scenarioId: string, signal?: AbortSignal): Promise<RemoteResult<ScenarioDetail>>
  getSourceExcerpt(deckId: string, sourceId: string, signal?: AbortSignal): Promise<RemoteResult<SourceExcerpt>>
  listAttempts(input: ListAttempts, signal?: AbortSignal): Promise<RemoteResult<AttemptList>>
  submitDrillAttempt(input: SubmitDrillAttempt, signal?: AbortSignal): Promise<RemoteResult<DrillAttempt>>
  retryDrillAttempt(attemptId: string, signal?: AbortSignal): Promise<RemoteResult<DrillAttempt>>
  releaseAttemptHandle(attemptId: string, signal?: AbortSignal): Promise<RemoteResult<boolean>>
  deleteDrillAttempt(attemptId: string, signal?: AbortSignal): Promise<RemoteResult<boolean>>
  getAttemptDetail(attemptId: string, signal?: AbortSignal): Promise<RemoteResult<AttemptDetail>>
  sendFollowUp(
    attemptId: string,
    text: string,
    signal?: AbortSignal,
  ): RemoteStreamHandle<FollowUpStreamEvent, never>
  updateAttemptNote(attemptId: string, note: string, signal?: AbortSignal): Promise<RemoteResult<DrillAttempt>>
  followAttemptStream(attemptId: string, signal?: AbortSignal): RemoteStreamHandle<AttemptStreamEvent, never>
  followStore(deckId: string, signal?: AbortSignal): RemoteStreamHandle<StoreEvent, never>
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface TypertRemoteNamespaceMap {
    gdPractice: GdPracticeNamespace
  }
  interface RemoteErrorDetailsMap {
    'gd-practice/deck-not-found': { readonly deckId: string }
    'gd-practice/scenario-not-found': { readonly deckId: string; readonly scenarioId: string }
    'gd-practice/source-not-found': { readonly deckId: string; readonly sourceId: string }
    'gd-practice/action-forbidden': { readonly action: string }
    'gd-practice/attempt-not-found': { readonly attemptId: string }
    'gd-practice/attempt-not-retryable': { readonly attemptId: string; readonly status: string }
    'gd-practice/attempt-busy': { readonly attemptId: string }
    'gd-practice/follow-up-empty': { readonly attemptId: string }
    'gd-practice/note-too-long': { readonly attemptId: string; readonly maxChars: number }
    'gd-practice/note-forbidden': { readonly attemptId: string; readonly coachAttemptId: string }
  }
}

function strictCodec<T>(schema: z.ZodType<T>, typeSymbol: string, description: string): TypertRemoteCodecSpec {
  return { mode: 'strict', typeSymbol, description, create: () => schema }
}

function identifierParameter(name: string, description: string): TypertRemoteParameterSpec {
  const schema = z.string().regex(DECK_ID_PATTERN)
  const codec = strictCodec(schema, `${GD_PRACTICE_PACKAGE}#${name}:parameter`, description)
  return { name, description, source: 'json', codec, strictCodec: codec }
}

function jsonParameter<T>(
  name: string,
  schema: z.ZodType<T>,
  description: string,
): TypertRemoteParameterSpec {
  const codec = strictCodec(schema, `${GD_PRACTICE_PACKAGE}#${name}:parameter`, description)
  return { name, description, source: 'json', codec, strictCodec: codec }
}

function unaryMethod(
  description: string,
  parameters: readonly TypertRemoteParameterSpec[],
  result: TypertRemoteCodecSpec,
): TypertRemoteMethodSpec {
  return {
    service: GD_PRACTICE_NAMESPACE,
    description,
    invocation: { kind: 'direct' },
    parameters,
    cancellation: { parameter: 'signal' },
    result,
  }
}

function streamMethod(
  description: string,
  parameters: readonly TypertRemoteParameterSpec[],
  result: TypertRemoteCodecSpec,
): TypertRemoteMethodSpec {
  return { ...unaryMethod(description, parameters, result), mode: 'stream' }
}

const methods: TypertRemoteSpec['methods'] = {
  [`${GD_PRACTICE_NAMESPACE}/getPreferences`]: unaryMethod(
    'Read the plugin settings the browser face applies: speech provider preference and default reveal pace.',
    [],
    strictCodec(DrillPreferencesSchema, `${GD_PRACTICE_PACKAGE}#getPreferences:result`, 'plugin preferences'),
  ),
  [`${GD_PRACTICE_NAMESPACE}/listDecks`]: unaryMethod(
    'List the loadable Scenario Decks under the configured decks root.',
    [],
    strictCodec(DeckListSchema, `${GD_PRACTICE_PACKAGE}#listDecks:result`, 'loadable decks plus scan diagnostics'),
  ),
  [`${GD_PRACTICE_NAMESPACE}/reloadDecks`]: unaryMethod(
    'Discard the cached deck scan and read every Scenario Deck from disk again.',
    [],
    strictCodec(DeckListSchema, `${GD_PRACTICE_PACKAGE}#reloadDecks:result`, 're-read decks plus scan diagnostics'),
  ),
  [`${GD_PRACTICE_NAMESPACE}/getDeckOverview`]: unaryMethod(
    'Read one deck selection: stages, scenario summaries, and warnings.',
    [identifierParameter('deckId', 'deck directory id under the decks root')],
    strictCodec(DeckOverviewSchema, `${GD_PRACTICE_PACKAGE}#getDeckOverview:result`, 'one deck overview'),
  ),
  [`${GD_PRACTICE_NAMESPACE}/getScenarioDetail`]: unaryMethod(
    'Read one Scenario Card with its resolved source tags and A4 inclusion badges.',
    [
      identifierParameter('deckId', 'deck directory id under the decks root'),
      identifierParameter('scenarioId', 'stable scenario id inside that deck'),
    ],
    strictCodec(ScenarioDetailSchema, `${GD_PRACTICE_PACKAGE}#getScenarioDetail:result`, 'one scenario reading pane'),
  ),
  [`${GD_PRACTICE_NAMESPACE}/getSourceExcerpt`]: unaryMethod(
    'Read the deck\'s bounded extract of one source catalog entry.',
    [identifierParameter('deckId', 'deck directory id under the decks root'), identifierParameter('sourceId', 'stable source catalog id')],
    strictCodec(SourceExcerptSchema, `${GD_PRACTICE_PACKAGE}#getSourceExcerpt:result`, 'bounded source excerpt'),
  ),
  [`${GD_PRACTICE_NAMESPACE}/listAttempts`]: unaryMethod(
    'List recent Drill Attempts of one deck, newest first.',
    [jsonParameter('input', ListAttemptsSchema, 'deck id and optional row bound')],
    strictCodec(AttemptListSchema, `${GD_PRACTICE_PACKAGE}#listAttempts:result`, 'bounded attempt page'),
  ),
  [`${GD_PRACTICE_NAMESPACE}/submitDrillAttempt`]: unaryMethod(
    'Persist one Drill Attempt and start its isolated Coach Agent evaluation.',
    [jsonParameter('input', SubmitDrillAttemptSchema, 'transcript, timing metrics, and interruption facts')],
    strictCodec(DrillAttemptSchema, `${GD_PRACTICE_PACKAGE}#submitDrillAttempt:result`, 'the persisted attempt'),
  ),
  [`${GD_PRACTICE_NAMESPACE}/retryDrillAttempt`]: unaryMethod(
    'Re-run the Coach Agent evaluation of a failed Drill Attempt.',
    [identifierParameter('attemptId', 'stable attempt id')],
    strictCodec(DrillAttemptSchema, `${GD_PRACTICE_PACKAGE}#retryDrillAttempt:result`, 'the attempt restored to submitting'),
  ),
  [`${GD_PRACTICE_NAMESPACE}/releaseAttemptHandle`]: unaryMethod(
    'Dispose the live Coach Agent handle of one attempt without aborting its evaluation.',
    [identifierParameter('attemptId', 'stable attempt id')],
    strictCodec(z.boolean(), `${GD_PRACTICE_PACKAGE}#releaseAttemptHandle:result`, 'whether an idle handle was disposed'),
  ),
  [`${GD_PRACTICE_NAMESPACE}/getAttemptDetail`]: unaryMethod(
    'Cold-read one Drill Attempt with its stored evaluation and Session follow-up history.',
    [identifierParameter('attemptId', 'stable attempt id')],
    strictCodec(AttemptDetailSchema, `${GD_PRACTICE_PACKAGE}#getAttemptDetail:result`, 'the attempt and its follow-up history'),
  ),
  [`${GD_PRACTICE_NAMESPACE}/sendFollowUp`]: streamMethod(
    'Ask a follow-up question in one attempt, resuming its Coach Session on demand.',
    [
      identifierParameter('attemptId', 'stable attempt id'),
      jsonParameter('text', z.string().min(1), 'the follow-up question'),
    ],
    strictCodec(
      FollowUpStreamEventSchema,
      `${GD_PRACTICE_PACKAGE}#sendFollowUp:result`,
      'one follow-up answer frame',
    ),
  ),
  [`${GD_PRACTICE_NAMESPACE}/updateAttemptNote`]: unaryMethod(
    'Persist the personal review note of one Drill Attempt.',
    [
      identifierParameter('attemptId', 'stable attempt id'),
      jsonParameter('note', z.string(), 'note body; an empty string clears it'),
    ],
    strictCodec(DrillAttemptSchema, `${GD_PRACTICE_PACKAGE}#updateAttemptNote:result`, 'the updated attempt'),
  ),
  [`${GD_PRACTICE_NAMESPACE}/deleteDrillAttempt`]: unaryMethod(
    'Delete one Drill Attempt record, disposing its live handle and keeping the Session log.',
    [identifierParameter('attemptId', 'stable attempt id')],
    strictCodec(z.boolean(), `${GD_PRACTICE_PACKAGE}#deleteDrillAttempt:result`, 'whether the record was removed'),
  ),
  [`${GD_PRACTICE_NAMESPACE}/followAttemptStream`]: streamMethod(
    'Follow one attempt: live review Markdown and terminal snapshots.',
    [identifierParameter('attemptId', 'stable attempt id')],
    strictCodec(
      AttemptStreamEventSchema,
      `${GD_PRACTICE_PACKAGE}#followAttemptStream:result`,
      'one attempt stream frame',
    ),
  ),
  [`${GD_PRACTICE_NAMESPACE}/followStore`]: streamMethod(
    'Follow one deck: attempt pages on every store change, plus deck reload hints.',
    [identifierParameter('deckId', 'deck directory id under the decks root')],
    strictCodec(StoreEventSchema, `${GD_PRACTICE_PACKAGE}#followStore:result`, 'one store stream frame'),
  ),
}

/** Lazy descriptor/method index used by both the Host and the browser assembly. */
export const GD_PRACTICE_REMOTE = createTypertRemoteInfo(
  { package: GD_PRACTICE_PACKAGE, methods },
  z,
)

/** The browser contribution mounted into `ctx.remote`. */
export const GD_PRACTICE_CONTRIBUTION: TypertRemoteContribution = {
  package: GD_PRACTICE_PACKAGE,
  descriptors: GD_PRACTICE_REMOTE.descriptors,
}
