/**
 * Trailing-JSON extraction for Coach Agent turn 1. The review panel renders
 * only the three-section Markdown, so the fence must disappear while the
 * response is still streaming, not only at completion.
 */
import { z } from 'zod'
import type { AttemptEvaluation } from '../attempt/model'

const OPENING_FENCE = /^\s*```json\s*$/i
const CLOSING_FENCE = /^\s*```\s*$/

/** Shape the Coach Agent is instructed to append; extra keys are ignored for resilience. */
const EVALUATION_JSON = z.object({
  overallSummary: z.string(),
  dimensions: z.array(
    z.object({
      key: z.string(),
      label: z.string(),
      score: z.number().optional(),
      comment: z.string(),
    }),
  ),
  actionableTips: z.array(z.string()).optional(),
})

export interface SplitCoachMarkdown {
  /** Review body without the trailing JSON block. */
  markdown: string
  /** JSON source text of the trailing block, when it is closed. */
  json?: string
}

function trimTrailingBlankLines(lines: readonly string[]): string {
  return lines.join('\n').replace(/\s+$/, '')
}

/**
 * Split one Coach Agent response into its renderable Markdown and its trailing
 * JSON block. An unclosed trailing fence (mid-stream) hides everything after
 * it, so the panel never flashes raw JSON.
 *
 * @param raw - assembled assistant Markdown so far.
 * @returns the visible Markdown and, when the fence is closed, its JSON text.
 */
export function splitCoachMarkdown(raw: string): SplitCoachMarkdown {
  const lines = raw.split('\n')
  for (let start = lines.length - 1; start >= 0; start -= 1) {
    if (!OPENING_FENCE.test(lines[start] ?? '')) continue
    let close = -1
    for (let index = start + 1; index < lines.length; index += 1) {
      if (CLOSING_FENCE.test(lines[index] ?? '')) {
        close = index
        break
      }
    }
    if (close === -1) {
      // Still streaming: hide the partial block, but keep no JSON yet.
      return { markdown: trimTrailingBlankLines(lines.slice(0, start)) }
    }
    if (lines.slice(close + 1).join('\n').trim() !== '') continue
    return {
      markdown: trimTrailingBlankLines(lines.slice(0, start)),
      json: lines.slice(start + 1, close).join('\n').trim(),
    }
  }
  return { markdown: trimTrailingBlankLines(lines) }
}

/** Renderable review Markdown for the streaming panel and the stored record. */
export function visibleCoachMarkdown(raw: string): string {
  return splitCoachMarkdown(raw).markdown
}

/**
 * Merge a parsed trailing JSON block into the persistent evaluation. Missing,
 * malformed, or shape-invalid JSON still yields a completed evaluation that
 * keeps the full Markdown review.
 *
 * @param raw - assembled assistant Markdown.
 * @returns the evaluation record to persist.
 */
export function evaluationFromCoachMarkdown(raw: string): AttemptEvaluation {
  const { markdown, json } = splitCoachMarkdown(raw)
  const base: AttemptEvaluation = { overallSummary: '', dimensions: [], rawMarkdown: markdown }
  if (json === undefined) return base
  let value: unknown
  try {
    value = JSON.parse(json)
  } catch {
    return base
  }
  const parsed = EVALUATION_JSON.safeParse(value)
  return parsed.success ? { ...base, ...parsed.data } : base
}
