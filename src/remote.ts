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
  AttemptStreamEventSchema,
  DrillAttemptSchema,
  SubmitDrillAttemptSchema,
  type AttemptStreamEvent,
  type DrillAttempt,
  type SubmitDrillAttempt,
} from './attempt/model'
import {
  DeckListSchema,
  DeckOverviewSchema,
  ScenarioDetailSchema,
  type DeckList,
  type DeckOverview,
  type ScenarioDetail,
} from './deck/view'

export const GD_PRACTICE_PACKAGE = '@local/dsh-gd-practitioner'
export const GD_PRACTICE_NAMESPACE = 'gdPractice'

const DECK_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/

/** Mounted Client namespace for `ctx.remote.gdPractice`. */
export interface GdPracticeNamespace {
  listDecks(signal?: AbortSignal): Promise<RemoteResult<DeckList>>
  reloadDecks(signal?: AbortSignal): Promise<RemoteResult<DeckList>>
  getDeckOverview(deckId: string, signal?: AbortSignal): Promise<RemoteResult<DeckOverview>>
  getScenarioDetail(deckId: string, scenarioId: string, signal?: AbortSignal): Promise<RemoteResult<ScenarioDetail>>
  submitDrillAttempt(input: SubmitDrillAttempt, signal?: AbortSignal): Promise<RemoteResult<DrillAttempt>>
  retryDrillAttempt(attemptId: string, signal?: AbortSignal): Promise<RemoteResult<DrillAttempt>>
  releaseAttemptHandle(attemptId: string, signal?: AbortSignal): Promise<RemoteResult<boolean>>
  followAttemptStream(attemptId: string, signal?: AbortSignal): RemoteStreamHandle<AttemptStreamEvent, never>
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface TypertRemoteNamespaceMap {
    gdPractice: GdPracticeNamespace
  }
  interface RemoteErrorDetailsMap {
    'gd-practice/deck-not-found': { readonly deckId: string }
    'gd-practice/scenario-not-found': { readonly deckId: string; readonly scenarioId: string }
    'gd-practice/attempt-not-found': { readonly attemptId: string }
    'gd-practice/attempt-not-retryable': { readonly attemptId: string; readonly status: string }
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
  [`${GD_PRACTICE_NAMESPACE}/followAttemptStream`]: streamMethod(
    'Follow one attempt: live review Markdown and terminal snapshots.',
    [identifierParameter('attemptId', 'stable attempt id')],
    strictCodec(
      AttemptStreamEventSchema,
      `${GD_PRACTICE_PACKAGE}#followAttemptStream:result`,
      'one attempt stream frame',
    ),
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
