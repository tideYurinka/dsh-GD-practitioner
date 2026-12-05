/**
 * Zod mirrors of `schemas/deck.schema.json`, `schemas/scenario-card.schema.json`,
 * and `schemas/a4-sheet.schema.json`. Local Scenario Decks are read with zero
 * format conversion, so these stay 1:1 with the repository's JSON Schemas: same
 * required fields, same patterns, same closed object shape.
 */
import { z } from 'zod'

const nonEmpty = z.string().min(1)
const slug = z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'expected a lowercase slug')

/** `uniqueItems: true` of the repository schemas. */
function unique<Item extends z.ZodType>(item: Item): z.ZodArray<Item> {
  return z.array(item).refine(values => new Set(values).size === values.length, 'items must be unique')
}
const stageId = z.string().regex(/^[a-z0-9][a-z0-9_-]*$/, 'expected a lowercase stage id')

const sourceEntry = z.strictObject({
  id: slug,
  tag: z.string().regex(/^[A-Z0-9]{1,4}$/, 'expected a static bracket tag'),
  kind: z.enum(['main', 'assigned_source', 'peer_source', 'external']),
  label: nonEmpty,
  spokenCitation: nonEmpty.optional(),
  a4Legend: nonEmpty.optional(),
  verificationNote: nonEmpty.optional(),
}).superRefine((entry, ctx) => {
  if (entry.kind !== 'external') return
  for (const field of ['spokenCitation', 'a4Legend', 'verificationNote'] as const) {
    if (entry[field] === undefined) {
      ctx.addIssue({ code: 'custom', path: [field], message: `external sources require ${field}` })
    }
  }
  if (!/^[1-9][0-9]*$/.test(entry.tag)) {
    ctx.addIssue({ code: 'custom', path: ['tag'], message: 'external sources use a numeric tag' })
  }
})

const stage = z.strictObject({
  id: stageId,
  label: nonEmpty,
  targetDurationMinutes: nonEmpty.optional(),
  description: nonEmpty,
})

const rubricDimension = z.strictObject({
  key: z.string().regex(/^[a-z][a-z0-9_]*$/, 'expected a lowercase rubric key'),
  label: nonEmpty,
  maxScore: z.number().int().min(1),
  band5Summary: nonEmpty,
})

const rubric = z.strictObject({
  maxTotalScore: z.number().int().min(1),
  dimensions: z.array(rubricDimension).min(1),
})

/** `deck.yaml` of one Scenario Deck. */
export const scenarioDeckSchema = z.strictObject({
  id: slug,
  title: nonEmpty,
  cardLanguage: z.string().min(2),
  strictExamLanguage: z.boolean(),
  focusSourceId: slug.optional(),
  notes: z.string().optional(),
  stages: z.array(stage).min(1),
  rubric,
  sourceCatalog: z.array(sourceEntry).min(1),
})

const discussionTurn = z.strictObject({
  speaker: nonEmpty,
  text: nonEmpty,
})

const speakingCard = z.strictObject({
  id: slug,
  moveType: z.string().regex(/^[a-z][a-z0-9_]{1,31}$/, 'expected a snake_case move type'),
  whenToUse: z.string().regex(
    /^@\s+[^\r\n]+\s*(?:→|->)\s*\[[^\]\s]{1,4}\]\s+[^\r\n]+$/,
    'expected a single-line "@ <trigger> -> [<symbol>] <action>" cue',
  ),
  sourceRefs: unique(slug).min(1),
  examOutline: z.array(nonEmpty).min(1),
  practiceScript: z.strictObject({
    text: nonEmpty,
    estimatedSeconds: z.number().int().min(1).max(150),
  }),
})

/** `scenarios/<scenario-id>.yaml`, one Scenario Card with its Speaking Cards. */
export const scenarioCardSchema = z.strictObject({
  id: slug,
  order: z.number().int().min(1),
  title: nonEmpty,
  stage: stageId,
  sourcePerspective: z.enum(['core', 'peer', 'cross', 'open']),
  sourceRefs: unique(slug).optional(),
  likelihood: z.number().int().min(1).max(5),
  likelihoodReason: nonEmpty.optional(),
  background: nonEmpty,
  priorTurns: z.array(discussionTurn).optional(),
  latestTurn: discussionTurn,
  speakingCards: z.array(speakingCard).min(1),
})

const a4Section = z.strictObject({
  id: stageId,
  title: nonEmpty,
  speakingCardIds: unique(slug).min(1),
})

/** Optional `a4-sheet.yaml` manifest selecting Speaking Cards for the A4 sheet. */
export const a4SheetSchema = z.strictObject({
  deckId: slug,
  title: nonEmpty,
  notesPolicy: z.string().optional(),
  sections: z.array(a4Section).min(1),
})

export type ScenarioDeck = z.infer<typeof scenarioDeckSchema>
export type ScenarioCard = z.infer<typeof scenarioCardSchema>
export type A4Sheet = z.infer<typeof a4SheetSchema>

/**
 * Render one failed parse as a compact, single-line diagnostic.
 * @param error - the validation failure.
 * @returns e.g. `speakingCards.0.moveType: expected a snake_case move type`.
 */
export function describeValidationError(error: z.ZodError): string {
  return error.issues
    .map(issue => `${issue.path.length === 0 ? '(root)' : issue.path.join('.')}: ${issue.message}`)
    .join('; ')
}
