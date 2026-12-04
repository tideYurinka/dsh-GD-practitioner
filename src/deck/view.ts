/**
 * Wire-safe projections of a loaded deck for the Scenario Drill view. These
 * shapes cross the Remote boundary unchanged: they are derived from validated
 * YAML without renaming fields, renumbering catalog tags, or converting the
 * flat Exam Outline strings.
 */
import { z } from 'zod'

/** Structured, non-blocking load diagnostic. */
export const DeckLoadWarningSchema = z.strictObject({
  source: z.enum(['deck', 'scenario', 'a4']),
  code: z.enum(['yaml', 'schema', 'language', 'io']),
  file: z.string(),
  message: z.string(),
  deckId: z.string().optional(),
  scenarioId: z.string().optional(),
})

/** A header row for one loadable Scenario Deck. */
export const DeckSummarySchema = z.strictObject({
  id: z.string(),
  title: z.string(),
  cardLanguage: z.string(),
  scenarioCount: z.number().int().min(0),
  /** Rubric ceiling the tree scales its score icons against. */
  maxTotalScore: z.number().int().min(1),
})

/** One deck stage definition as the browser displays it. */
export const StageViewSchema = z.strictObject({
  id: z.string(),
  label: z.string(),
})

/** A compact Scenario Card row for the left scenario list. */
export const ScenarioSummarySchema = z.strictObject({
  id: z.string(),
  order: z.number().int().min(1),
  title: z.string(),
  stage: z.string(),
  likelihood: z.number().int().min(1).max(5),
  speakingCardCount: z.number().int().min(0),
})

/** The deck list plus diagnostics that are not attributable to a listed deck. */
export const DeckListSchema = z.strictObject({
  decks: z.array(DeckSummarySchema),
  warnings: z.array(DeckLoadWarningSchema),
})

/** Everything the left pane and control bar need for one deck. */
export const DeckOverviewSchema = z.strictObject({
  deck: DeckSummarySchema,
  stages: z.array(StageViewSchema),
  scenarios: z.array(ScenarioSummarySchema),
  warnings: z.array(DeckLoadWarningSchema),
})

/** One source catalog entry referenced by a Speaking Card. */
export const SourceEntryViewSchema = z.strictObject({
  id: z.string(),
  tag: z.string(),
  kind: z.enum(['main', 'assigned_source', 'peer_source', 'external']),
  label: z.string(),
  spokenCitation: z.string().optional(),
  a4Legend: z.string().optional(),
})

/** A Speaking Card with its resolved static sources and A4 inclusion badge. */
export const SpeakingCardViewSchema = z.strictObject({
  id: z.string(),
  moveType: z.string(),
  whenToUse: z.string(),
  sourceRefs: z.array(z.string()),
  examOutline: z.array(z.string()),
  practiceScript: z.strictObject({
    text: z.string(),
    estimatedSeconds: z.number().int().min(1).max(150),
  }),
  sources: z.array(SourceEntryViewSchema),
  a4Included: z.boolean(),
})

/** Longest source excerpt the Host returns; a longer extract from the deck is cut. */
export const SOURCE_EXCERPT_MAX_CHARS = 2000

/** One bounded source read: the catalog entry plus the deck's Exam Outline evidence. */
export const SourceExcerptSchema = z.strictObject({
  source: SourceEntryViewSchema,
  excerpt: z.string(),
  truncated: z.boolean(),
})

/** The right reading pane for one Scenario Card. */
export const ScenarioDetailSchema = z.strictObject({
  scenario: ScenarioSummarySchema,
  stageLabel: z.string(),
  background: z.string(),
  priorTurns: z.array(z.strictObject({ speaker: z.string(), text: z.string() })),
  latestTurn: z.strictObject({ speaker: z.string(), text: z.string() }),
  speakingCards: z.array(SpeakingCardViewSchema),
  a4Title: z.string().optional(),
})

export type DeckLoadWarning = z.infer<typeof DeckLoadWarningSchema>
export type DeckSummary = z.infer<typeof DeckSummarySchema>
export type StageView = z.infer<typeof StageViewSchema>
export type ScenarioSummary = z.infer<typeof ScenarioSummarySchema>
export type DeckList = z.infer<typeof DeckListSchema>
export type DeckOverview = z.infer<typeof DeckOverviewSchema>
export type SourceEntryView = z.infer<typeof SourceEntryViewSchema>
export type SpeakingCardView = z.infer<typeof SpeakingCardViewSchema>
export type ScenarioDetail = z.infer<typeof ScenarioDetailSchema>
export type SourceExcerpt = z.infer<typeof SourceExcerptSchema>
