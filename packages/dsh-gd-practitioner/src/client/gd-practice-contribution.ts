/**
 * Remote contribution for the `gdPractice` namespace.
 *
 * Inside the Harness workspace the Typert generator emits this artifact from the
 * Host signatures. This bundle is authored outside that workspace, so the same
 * descriptors are declared here: the gateway's source-mode dispatch resolves the
 * live Host service and its Remote markers, and these descriptors tell the Client
 * which endpoints exist. Wire argument names and order must match the Host
 * parameters exactly, because the gateway checks the argument set.
 *
 * Values are plain JSON validated by the Host's Zod deck schemas, so both codecs
 * are the identity parser rather than a duplicated client-side schema.
 */
import type {
  InvocationDescriptor,
  InvocationParameterDescriptor,
  TypertCodec,
  TypertRemoteContribution,
} from '@deepseek-ai/dsh-typert-protocol'

/** Package name the contribution mounts under. */
const PACKAGE_NAME = '@local/dsh-gd-practitioner'
/** Cordis service key and wire namespace of the Host service. */
const NAMESPACE = 'gdPractice'

/** Identity codec: the Host owns validation of every value on this wire. */
function jsonCodec(typeSymbol: string): TypertCodec {
  return {
    mode: 'strict',
    typeSymbol,
    create: () => ({ parse: (value: unknown) => value }),
  }
}

/**
 * One JSON parameter. An optional Host argument is declared `acceptsUndefined`,
 * which is what lets the gateway accept a call that omits it.
 */
function parameter(name: string, optional: boolean): InvocationParameterDescriptor {
  return {
    name,
    wire: name,
    source: 'json',
    codec: jsonCodec('json'),
    ...optional ? { acceptsUndefined: true } : {},
  }
}

/** One endpoint; `optional` names the Host parameters declared `T | undefined`. */
function descriptor(
  method: string,
  parameters: readonly string[],
  optional: readonly string[] = [],
): InvocationDescriptor {
  return {
    id: `${PACKAGE_NAME}#${NAMESPACE}/${method}`,
    service: NAMESPACE,
    namespace: NAMESPACE,
    method,
    invocation: { kind: 'direct' },
    parameters: parameters.map(name => parameter(name, optional.includes(name))),
    result: jsonCodec('json'),
  }
}

/** A streaming endpoint: the Host yields items until the caller cancels. */
function stream(method: string, parameters: readonly string[]): InvocationDescriptor {
  return {
    ...descriptor(method, parameters),
    mode: 'stream',
    cancellation: { parameter: 'signal' },
  }
}

/** Endpoints the Scenario Drill view calls, in Host declaration order. */
export const GD_PRACTICE_CONTRIBUTION: TypertRemoteContribution = {
  package: PACKAGE_NAME,
  descriptors: [
    descriptor('listDecks', ['sessionId'], ['sessionId']),
    descriptor('reloadDecks', ['sessionId'], ['sessionId']),
    descriptor('getScenarioDetail', ['deckId', 'scenarioId', 'sessionId'], ['sessionId']),
    descriptor('getDeckOverview', ['deckId', 'sessionId'], ['sessionId']),
    descriptor('getSourceExcerpt', ['deckId', 'sourceId', 'sessionId'], ['sessionId']),
    descriptor('getPreferences', []),
    descriptor('submitDrillAttempt', ['deckId', 'submission', 'parentSessionId'], ['parentSessionId']),
    descriptor('retryDrillAttempt', ['attemptId', 'sessionId'], ['sessionId']),
    stream('followAttemptStream', ['attemptId']),
    descriptor('listAttempts', ['deckId', 'limit'], ['limit']),
    descriptor('deleteDrillAttempt', ['attemptId']),
    stream('followStore', ['deckId']),
    descriptor('getAttemptDetail', ['attemptId']),
    stream('sendFollowUp', ['attemptId', 'question']),
    descriptor('releaseAttemptHandle', ['attemptId']),
    descriptor('updateAttemptNote', ['attemptId', 'note']),
  ],
}
