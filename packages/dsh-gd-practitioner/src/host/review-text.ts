/**
 * Review text handling: split the Coach Agent's markdown from the trailing
 * structured block, live while it streams and once more at completion.
 *
 * The streaming path must never flash a fence or a half-written brace, so a
 * partially typed fence at the tail is trimmed as well.
 */
import { z } from 'zod'

import type { DrillEvaluation } from '../shared/contract.js'

/** Case-insensitive opening of the structured block. */
const OPEN_FENCE = /```json/giu
/** A tail that could still become the opening fence. */
const PARTIAL_FENCE = '```json'

/** One split of a stream in progress. */
export interface ReviewSplit {
  /** Everything before the structured block, trailing whitespace removed. */
  markdown: string
  /** The structured block body, when one has started. */
  json: string | undefined
}

/** Trailing characters that could still grow into the opening fence. */
function partialFenceStart(text: string): number | undefined {
  const lineStart = text.lastIndexOf('\n') + 1
  const tail = text.slice(lineStart).trimEnd()
  if (tail.length === 0 || tail.length >= PARTIAL_FENCE.length) return undefined
  if (!PARTIAL_FENCE.startsWith(tail.toLowerCase())) return undefined
  return lineStart
}

/**
 * Split one review text into its markdown and its structured block.
 * @param text - the raw accumulated reply, complete or in progress.
 * @returns the visible markdown plus the fence body when the block has begun.
 */
export function splitReview(text: string): ReviewSplit {
  const matches = [...text.matchAll(OPEN_FENCE)]
  const opening = matches.at(-1)
  if (opening?.index === undefined) {
    const partial = partialFenceStart(text)
    return { markdown: (partial === undefined ? text : text.slice(0, partial)).trimEnd(), json: undefined }
  }
  const body = text.slice(opening.index + opening[0].length)
  const closing = body.search(/```/u)
  const json = closing === -1 ? body : body.slice(0, closing)
  return { markdown: text.slice(0, opening.index).trimEnd(), json }
}

const reviewBlockSchema = z.object({
  overallSummary: z.string().default(''),
  dimensions: z.array(z.object({
    key: z.string().min(1),
    label: z.string().min(1),
    score: z.number().optional(),
    comment: z.string().default(''),
  })).default([]),
  actionableTips: z.array(z.string()).optional(),
})

/**
 * Turn one settled reply into a stored evaluation.
 *
 * A missing or malformed block never throws away the review: the markdown is
 * kept as the whole evaluation and the structured fields stay empty.
 * @param markdown - the visible review body.
 * @param json - the structured block body, when the reply carried one.
 * @returns the evaluation to persist.
 */
export function parseEvaluation(markdown: string, json: string | undefined): DrillEvaluation {
  const empty: DrillEvaluation = { overallSummary: '', dimensions: [], rawMarkdown: markdown }
  if (json === undefined) return empty
  let parsed: unknown
  try {
    parsed = JSON.parse(json.trim().replace(/^```|```$/gu, ''))
  } catch {
    return empty
  }
  const result = reviewBlockSchema.safeParse(parsed)
  if (!result.success) return empty
  const { overallSummary, dimensions, actionableTips } = result.data
  return {
    overallSummary,
    dimensions,
    ...actionableTips === undefined ? {} : { actionableTips },
    rawMarkdown: markdown,
  }
}
