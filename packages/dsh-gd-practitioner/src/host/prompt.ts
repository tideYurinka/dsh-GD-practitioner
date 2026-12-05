/**
 * Turn 1 prompt assembly for the Coach Agent.
 *
 * The submission's three timing fields are structurally absent here: the builder
 * only accepts {@link ReviewSubject}, so no future edit can leak a wait or
 * speaking duration into a review prompt.
 */
import type { ScenarioDetail, SourceEntryView } from '../shared/contract.js'
import type { CoachCommentLanguage } from './coach-config.js'
import type { ScenarioDeck } from './schemas.js'

/**
 * The part of a submission the Coach Agent may see: what the learner said, and
 * how much of the latest turn they had read when they jumped in.
 */
export interface ReviewSubject {
  editedTranscript: string
  rawTranscript?: string
  interruptedEarly: boolean
  latestTurnRevealedText: string
}

/** Everything one Turn 1 prompt is assembled from. */
export interface TurnOneInput {
  deck: ScenarioDeck
  detail: ScenarioDetail
  /** Localized label of the scenario's stage, when the deck defines one. */
  stageLabel: string | undefined
  subject: ReviewSubject
  commentLanguage: CoachCommentLanguage
}

/** How the coach names the languages it writes in. */
function languageRule(language: CoachCommentLanguage): string {
  return language === 'en'
    ? 'Write all commentary in English; keep every quoted or rewritten sentence in natural B2+/C1 English.'
    : 'Write all commentary in Chinese; keep every quoted or rewritten sentence in natural B2+/C1 English.'
}

/**
 * The Coach Agent's complete system prompt.
 *
 * It is static: the scenario material arrives as the Turn 1 user message, so
 * re-evaluating the same attempt reuses this text unchanged.
 * @param language - commentary language from the plugin row.
 * @returns the complete system prompt for one Coach Session.
 */
export function buildCoachSystemPrompt(language: CoachCommentLanguage): string {
  return [
    'You are the oral-coaching evaluator for a timed academic engineering group discussion drill.',
    'You receive one discussion scenario and the learner\'s own spoken contribution, and you return a short review that makes their next answer stronger.',
    '',
    '## How to judge',
    '- Judge only what the transcript shows: reasoning, stance, structure, range and accuracy of spoken English, and how directly the contribution answers the latest discussion turn.',
    '- Never comment on pronunciation, accent, eye contact, body language, note reading, or audio quality. You cannot observe them.',
    '- Never comment on how long the learner waited before speaking or how long they spoke. Timings are not evidence and are never given to you.',
    '- The recommended Speaking Cards are optional strategy references, not an answer key. A learner who takes a different angle is not penalised; judge whether their own angle is carried convincingly.',
    '- When the material marks the latest turn as interrupted, judge responsiveness strictly against the revealed prefix printed there. Never penalise the learner for words that had not appeared on their screen yet.',
    '- Score every rubric dimension named in the material with an integer between 0 and that dimension\'s maximum, and justify each score from the transcript.',
    '',
    '## What to return',
    'Three concise sections:',
    '1. **Overall** - two or three sentences, including the total score out of the rubric total.',
    '2. **Upgrades** - two or three pairs of the learner\'s own wording mapped to a natural B2+/C1 spoken version, each with a few words on why it lands better.',
    '3. **Polished spoken version** - 65 to 100 words that keep the learner\'s own stance and content, ready to say aloud.',
    '',
    'Then one fenced json block as the very last thing in your reply, with exactly this shape:',
    '```json',
    '{"overallSummary":"...","dimensions":[{"key":"...","label":"...","score":0,"comment":"..."}],"actionableTips":["..."]}',
    '```',
    'The json `dimensions` mirror the rubric dimensions in the material, one entry each. Add nothing after the json block.',
    '',
    languageRule(language),
  ].join('\n')
}

/** One source as a citable line, using the deck's static bracket tag. */
function sourceLine(entry: SourceEntryView): string {
  const citation = entry.spokenCitation === undefined
    ? ''
    : ` - cite aloud as: ${entry.spokenCitation}`
  return `- [${entry.tag}] ${entry.label}${citation}`
}

/** Every source the scenario's Speaking Cards reference, once, in card order. */
function matchedSources(detail: ScenarioDetail): SourceEntryView[] {
  const seen = new Set<string>()
  const sources: SourceEntryView[] = []
  for (const card of detail.speakingCards) {
    for (const source of card.sourceRefs) {
      if (seen.has(source.id)) continue
      seen.add(source.id)
      sources.push(source)
    }
  }
  return sources
}

/** The Speaking Cards as optional strategy references, never as required content. */
function speakingCardsBlock(detail: ScenarioDetail): string[] {
  const lines = [
    '## Recommended Speaking Cards (optional references, not an answer key)',
    'They show one angle the deck author found useful. Taking a different angle is fine.',
  ]
  for (const card of detail.speakingCards) {
    const tags = card.sourceRefs.map(source => `[${source.tag}]`).join(' ')
    lines.push(
      `- card "${card.id}" (${card.moveType})`,
      `  When to use: ${card.whenToUse}`,
      `  Sources: ${tags}`,
      `  Outline: ${card.examOutline.join(' | ')}`,
      `  Practice script (~${String(card.practiceScript.estimatedSeconds)}s): ${card.practiceScript.text}`,
    )
  }
  return lines
}

/** The latest turn, plus the interruption facts when the reader jumped in. */
function latestTurnBlock(subject: ReviewSubject, detail: ScenarioDetail): string[] {
  const lines = [
    `## Latest discussion turn`,
    `${detail.latestTurn.speaker}: ${detail.latestTurn.text}`,
  ]
  if (!subject.interruptedEarly) return lines
  lines.push(
    '',
    '**Interrupted turn.** The learner jumped in before this turn finished streaming, so the only part they had read was:',
    `"${subject.latestTurnRevealedText}"`,
    'Everything after that prefix is context for you alone. Do not count unread words against the learner\'s responsiveness.',
  )
  return lines
}

/** The rubric the coach scores against. */
function rubricBlock(deck: ScenarioDeck): string[] {
  const lines = [
    '## Rubric',
    `Total: ${String(deck.rubric.maxTotalScore)} points across these dimensions:`,
  ]
  for (const dimension of deck.rubric.dimensions) {
    lines.push(`- key "${dimension.key}" (${dimension.label}, max ${String(dimension.maxScore)}): ${dimension.band5Summary}`)
  }
  return lines
}

/**
 * Assemble one follow-up question for an attempt whose Turn 1 is already final.
 *
 * The rules live in the message, not the system prompt, because the same Coach
 * Session answers both turns and Turn 1's structured verdict must not repeat.
 * The reply follows the question's language rather than the configured review
 * language: a learner may switch languages between the drill and the question.
 * @param question - what the learner asked.
 * @returns the complete follow-up user message text.
 */
export function buildFollowUpPrompt(question: string): string {
  return [
    '## Follow-up question',
    question,
    '',
    'Reply with coaching the learner can use immediately:',
    '- Reply in the language of the question above, and keep every spoken English example in natural B2+/C1 English.',
    '- Stay within 80 words.',
    '- Do not re-score the attempt and do not return a json block; the Turn 1 verdict is final.',
  ].join('\n')
}

/**
 * Assemble the Turn 1 user message for one Drill Attempt.
 * @param input - scenario material, the reviewable submission, and the language.
 * @returns the complete user message text.
 */
export function buildTurnOnePrompt(input: TurnOneInput): string {
  const { deck, detail, stageLabel, subject } = input
  const lines = [
    '## Scenario',
    `Deck: ${deck.title}`,
    `Scenario: ${detail.title}`,
    ...stageLabel === undefined ? [] : [`Stage: ${stageLabel}`],
    '',
    '### Background',
    detail.background,
    '',
    '### Prior turns',
    ...detail.priorTurns.length === 0
      ? ['(none)']
      : detail.priorTurns.map(turn => `${turn.speaker}: ${turn.text}`),
    '',
    ...latestTurnBlock(subject, detail),
    '',
    '## Reading material this scenario refers to',
    ...matchedSources(detail).map(sourceLine),
    '',
    ...speakingCardsBlock(detail),
    '',
    '## The learner\'s contribution',
    ...subject.rawTranscript === undefined || subject.rawTranscript === subject.editedTranscript
      ? []
      : ['Speech recognition produced the text and the learner then corrected it; judge the corrected text.'],
    `"${subject.editedTranscript}"`,
    '',
    ...rubricBlock(deck),
    '',
    'Return the review now.',
  ]
  return lines.join('\n')
}
