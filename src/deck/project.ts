/** Derive the browser-facing projections from one validated deck load. */
import type { DeckCatalog, LoadedDeck } from './loader'
import type { ScenarioCard, SourceEntry } from './schemas'
import type {
  DeckList,
  DeckOverview,
  DeckSummary,
  ScenarioDetail,
  ScenarioSummary,
  SourceEntryView,
  SpeakingCardView,
  StageView,
} from './view'

export function toDeckList(catalog: DeckCatalog): DeckList {
  return { decks: catalog.decks.map(toDeckSummary), warnings: catalog.warnings }
}

function toDeckSummary(deck: LoadedDeck): DeckSummary {
  return {
    id: deck.meta.id,
    title: deck.meta.title,
    cardLanguage: deck.meta.cardLanguage,
    scenarioCount: deck.scenarios.length,
    maxTotalScore: deck.meta.rubric.maxTotalScore,
  }
}

export function toDeckOverview(deck: LoadedDeck): DeckOverview {
  return {
    deck: toDeckSummary(deck),
    stages: deck.meta.stages.map((stage): StageView => ({
      id: stage.id,
      label: stage.label,
    })),
    scenarios: deck.scenarios.map(loaded => toScenarioSummary(loaded.card)),
    warnings: deck.warnings,
  }
}

export function toScenarioDetail(deck: LoadedDeck, card: ScenarioCard): ScenarioDetail {
  const sources = new Map(deck.meta.sourceCatalog.map(entry => [entry.id, entry]))
  const included = a4IncludedCardIds(deck)
  const summary = toScenarioSummary(card)
  return {
    scenario: summary,
    stageLabel: stageLabelOf(deck, card.stage),
    background: card.background,
    priorTurns: card.priorTurns ?? [],
    latestTurn: card.latestTurn,
    speakingCards: card.speakingCards.map((speakingCard): SpeakingCardView => ({
      id: speakingCard.id,
      moveType: speakingCard.moveType,
      whenToUse: speakingCard.whenToUse,
      sourceRefs: speakingCard.sourceRefs,
      examOutline: speakingCard.examOutline,
      practiceScript: speakingCard.practiceScript,
      sources: speakingCard.sourceRefs
        .map(id => sources.get(id))
        .filter((entry): entry is SourceEntry => entry !== undefined)
        .map(toSourceEntryView),
      a4Included: included.has(speakingCard.id),
    })),
    ...deck.a4 === null ? {} : { a4Title: deck.a4.title },
  }
}

function toScenarioSummary(card: ScenarioCard): ScenarioSummary {
  return {
    id: card.id,
    order: card.order,
    title: card.title,
    stage: card.stage,
    likelihood: card.likelihood,
    speakingCardCount: card.speakingCards.length,
  }
}

function stageLabelOf(deck: LoadedDeck, stageId: string): string {
  return deck.meta.stages.find(stage => stage.id === stageId)?.label ?? stageId
}

function a4IncludedCardIds(deck: LoadedDeck): ReadonlySet<string> {
  const ids = new Set<string>()
  for (const section of deck.a4?.sections ?? []) {
    for (const id of section.speakingCardIds) ids.add(id)
  }
  return ids
}

function toSourceEntryView(entry: SourceEntry): SourceEntryView {
  return {
    id: entry.id,
    tag: entry.tag,
    kind: entry.kind,
    label: entry.label,
    ...entry.spokenCitation === undefined ? {} : { spokenCitation: entry.spokenCitation },
    ...entry.a4Legend === undefined ? {} : { a4Legend: entry.a4Legend },
  }
}
