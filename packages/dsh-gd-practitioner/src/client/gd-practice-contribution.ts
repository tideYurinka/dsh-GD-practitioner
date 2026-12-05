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

function parameter(name: string): InvocationParameterDescriptor {
  return { name, wire: name, source: 'json', codec: jsonCodec('string') }
}

function direct(method: string, parameters: readonly string[]): InvocationDescriptor {
  return {
    id: `${PACKAGE_NAME}#${NAMESPACE}/${method}`,
    service: NAMESPACE,
    namespace: NAMESPACE,
    method,
    invocation: { kind: 'direct' },
    parameters: parameters.map(parameter),
    result: jsonCodec('json'),
  }
}

/** Endpoints the Scenario Drill view calls, in Host declaration order. */
export const GD_PRACTICE_CONTRIBUTION: TypertRemoteContribution = {
  package: PACKAGE_NAME,
  descriptors: [
    direct('listDecks', []),
    direct('reloadDecks', []),
    direct('getScenarioDetail', ['deckId', 'scenarioId']),
    direct('getVoicePreference', []),
  ],
}
