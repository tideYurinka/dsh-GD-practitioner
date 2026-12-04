/**
 * Explicit Host registration of the Remote contract. The Host registers the
 * same descriptor set the browser mounts, which keeps dispatch strict on both
 * sides of the wire.
 */
import type { TypertContribution, TypertPackageModel } from '@deepseek-ai/dsh-typert-registry/types'
import { GD_PRACTICE_PACKAGE, GD_PRACTICE_NAMESPACE, GD_PRACTICE_REMOTE } from '../remote'

const HOST_MODEL: TypertPackageModel = {
  services: [
    {
      key: GD_PRACTICE_NAMESPACE,
      exportName: 'GdPracticeService',
      description: 'Read-only Scenario Deck browsing for the Scenario Drill conversation view.',
      tags: [],
      members: [
        {
          kind: 'method',
          name: 'listDecks',
          signature: 'listDecks(signal: AbortSignal): Promise<DeckList>',
          summary: 'List loadable decks and scan diagnostics.',
        },
        {
          kind: 'method',
          name: 'reloadDecks',
          signature: 'reloadDecks(signal: AbortSignal): Promise<DeckList>',
          summary: 'Discard the cached scan and read the decks root again.',
        },
        {
          kind: 'method',
          name: 'getDeckOverview',
          signature: 'getDeckOverview(deckId: string, signal: AbortSignal): Promise<DeckOverview>',
          summary: "Read one deck's stages, scenario summaries, and warnings.",
        },
        {
          kind: 'method',
          name: 'getScenarioDetail',
          signature: 'getScenarioDetail(deckId: string, scenarioId: string, signal: AbortSignal): Promise<ScenarioDetail>',
          summary: 'Read one Scenario Card with resolved tags and A4 inclusion badges.',
        },
      ],
      types: [],
    },
  ],
  events: [],
  objects: [],
}

export const GD_PRACTICE_HOST_CONTRIBUTION: TypertContribution = {
  package: GD_PRACTICE_PACKAGE,
  face: 'host',
  schemas: [],
  model: HOST_MODEL,
  invocations: GD_PRACTICE_REMOTE.descriptors,
}
