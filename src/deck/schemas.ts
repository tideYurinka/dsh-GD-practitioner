/**
 * Zod mirrors of the repository's Draft 2020-12 JSON Schemas under `schemas/`.
 * Deck YAML is parsed and validated without format conversion: property names,
 * ordering, and static catalog tags enter the runtime model unchanged.
 */
import { z } from 'zod'

const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/
const STAGE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]*$/
const DIMENSION_KEY_PATTERN = /^[a-z][a-z0-9_]*$/
const MOVE_TYPE_PATTERN = /^[a-z][a-z0-9_]{1,31}$/
const SOURCE_TAG_PATTERN = /^[A-Z0-9]{1,4}$/
const EXTERNAL_SOURCE_TAG_PATTERN = /^[1-9][0-9]*$/
const WHEN_TO_USE_PATTERN = /^@\s+[^\r\n]+\s*(?:→|->)\s*\[[^\]\s]{1,4}\]\s+[^\r\n]+$/

const idSchema = z.string().regex(ID_PATTERN)
const nonEmpty = z.string().min(1)

/** A named deck stage that groups Scenario Cards. */
export const StageDefinitionSchema = z.strictObject({
  id: z.string().regex(STAGE_ID_PATTERN),
  label: nonEmpty,
  targetDurationMinutes: nonEmpty.optional(),
  description: nonEmpty,
})

/** One rubric dimension descriptor. */
export const RubricDimensionSchema = z.strictObject({
  key: z.string().regex(DIMENSION_KEY_PATTERN),
  label: nonEmpty,
  maxScore: z.number().int().min(1),
  band5Summary: nonEmpty,
})

/** Deck rubric summary and its dimensions. */
export const RubricDefinitionSchema = z.strictObject({
  maxTotalScore: z.number().int().min(1),
  dimensions: z.array(RubricDimensionSchema).min(1),
})

/** A static source catalog entry; `tag` is the exact bracket code used by cards. */
export const SourceEntrySchema = z
  .strictObject({
    id: idSchema,
    tag: z.string().regex(SOURCE_TAG_PATTERN),
    kind: z.enum(['main', 'assigned_source', 'peer_source', 'external']),
    label: nonEmpty,
    spokenCitation: nonEmpty.optional(),
    a4Legend: nonEmpty.optional(),
    verificationNote: nonEmpty.optional(),
  })
  .superRefine((entry, refinement) => {
    if (entry.kind !== 'external') return
    for (const field of ['spokenCitation', 'a4Legend', 'verificationNote'] as const) {
      if (entry[field] === undefined) {
        refinement.addIssue({
          code: 'custom',
          path: [field],
          message: `external source "${entry.id}" requires ${field}`,
        })
      }
    }
    if (!EXTERNAL_SOURCE_TAG_PATTERN.test(entry.tag)) {
      refinement.addIssue({
        code: 'custom',
        path: ['tag'],
        message: `external source "${entry.id}" requires a numeric tag ("1".."99")`,
      })
    }
  })

/** One raw discussion turn. */
export const DiscussionTurnSchema = z.strictObject({
  speaker: nonEmpty,
  text: nonEmpty,
})

/** One recommended Speaking Card with the streamlined six-field contract. */
export const SpeakingCardSchema = z.strictObject({
  id: idSchema,
  moveType: z.string().regex(MOVE_TYPE_PATTERN),
  whenToUse: z.string().regex(WHEN_TO_USE_PATTERN),
  sourceRefs: z
    .array(idSchema)
    .min(1)
    .refine(items => new Set(items).size === items.length, 'sourceRefs must be unique'),
  examOutline: z.array(nonEmpty).min(1),
  practiceScript: z.strictObject({
    text: nonEmpty,
    estimatedSeconds: z.number().int().min(1).max(150),
  }),
})

/** One Scenario Card file under `<deck>/scenarios/<scenario-id>.yaml`. */
export const ScenarioCardSchema = z.strictObject({
  id: idSchema,
  order: z.number().int().min(1),
  title: nonEmpty,
  stage: z.string().regex(STAGE_ID_PATTERN),
  sourcePerspective: z.enum(['core', 'peer', 'cross', 'open']),
  sourceRefs: z
    .array(idSchema)
    .refine(items => new Set(items).size === items.length, 'sourceRefs must be unique')
    .optional(),
  likelihood: z.number().int().min(1).max(5),
  likelihoodReason: nonEmpty.optional(),
  background: nonEmpty,
  priorTurns: z.array(DiscussionTurnSchema).optional(),
  latestTurn: DiscussionTurnSchema,
  speakingCards: z.array(SpeakingCardSchema).min(1),
})

/** Deck metadata file `<deck>/deck.yaml`. */
export const ScenarioDeckSchema = z.strictObject({
  id: idSchema,
  title: nonEmpty,
  cardLanguage: z.string().min(2),
  strictExamLanguage: z.boolean(),
  focusSourceId: idSchema.optional(),
  notes: z.string().optional(),
  stages: z.array(StageDefinitionSchema).min(1),
  rubric: RubricDefinitionSchema,
  sourceCatalog: z.array(SourceEntrySchema).min(1),
})

/** Ordered single-sided A4 selection manifest `<deck>/a4-sheet.yaml`. */
export const A4SheetManifestSchema = z.strictObject({
  deckId: idSchema,
  title: nonEmpty,
  notesPolicy: z.string().optional(),
  sections: z
    .array(
      z.strictObject({
        id: z.string().regex(STAGE_ID_PATTERN),
        title: nonEmpty,
        speakingCardIds: z
          .array(idSchema)
          .min(1)
          .refine(items => new Set(items).size === items.length, 'speakingCardIds must be unique'),
      }),
    )
    .min(1),
})

export type StageDefinition = z.infer<typeof StageDefinitionSchema>
export type RubricDimension = z.infer<typeof RubricDimensionSchema>
export type RubricDefinition = z.infer<typeof RubricDefinitionSchema>
export type SourceEntry = z.infer<typeof SourceEntrySchema>
export type DiscussionTurn = z.infer<typeof DiscussionTurnSchema>
export type SpeakingCard = z.infer<typeof SpeakingCardSchema>
export type ScenarioCard = z.infer<typeof ScenarioCardSchema>
export type ScenarioDeck = z.infer<typeof ScenarioDeckSchema>
export type A4SheetManifest = z.infer<typeof A4SheetManifestSchema>
