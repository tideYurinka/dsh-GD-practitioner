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
      description: 'Scenario Deck browsing, Drill Attempt persistence, and Coach Agent streaming.',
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
        {
          kind: 'method',
          name: 'getSourceExcerpt',
          signature: 'getSourceExcerpt(deckId: string, sourceId: string, signal: AbortSignal): Promise<SourceExcerpt>',
          summary: 'Read one source catalog entry with its bounded Exam Outline evidence.',
        },
        {
          kind: 'method',
          name: 'listAttempts',
          signature: 'listAttempts(input: ListAttempts, signal: AbortSignal): Promise<AttemptList>',
          summary: "Read one deck's recent Drill Attempts, newest first and bounded.",
        },
        {
          kind: 'method',
          name: 'submitDrillAttempt',
          signature: 'submitDrillAttempt(input: SubmitDrillAttempt, signal: AbortSignal): Promise<DrillAttempt>',
          summary: 'Persist one Drill Attempt and start its isolated Coach Agent evaluation.',
        },
        {
          kind: 'method',
          name: 'retryDrillAttempt',
          signature: 'retryDrillAttempt(attemptId: string, signal: AbortSignal): Promise<DrillAttempt>',
          summary: 'Re-run the Coach Agent evaluation of a failed Drill Attempt.',
        },
        {
          kind: 'method',
          name: 'releaseAttemptHandle',
          signature: 'releaseAttemptHandle(attemptId: string, signal: AbortSignal): Promise<boolean>',
          summary: 'Dispose the live Coach Agent handle without aborting the evaluation.',
        },
        {
          kind: 'method',
          name: 'deleteDrillAttempt',
          signature: 'deleteDrillAttempt(attemptId: string, signal: AbortSignal): Promise<boolean>',
          summary: 'Delete one Drill Attempt record, keeping the native Session log.',
        },
        {
          kind: 'method',
          name: 'followAttemptStream',
          signature: 'followAttemptStream(attemptId: string, signal: AbortSignal): AsyncIterable<AttemptStreamEvent>',
          summary: 'Stream live review Markdown and terminal snapshots of one attempt.',
        },
        {
          kind: 'method',
          name: 'followStore',
          signature: 'followStore(deckId: string, signal: AbortSignal): AsyncIterable<StoreEvent>',
          summary: 'Stream attempt pages and deck reload hints for one deck.',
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
