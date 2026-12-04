/**
 * Coach Agent prompt contract for turn 1. Timing metrics are structurally
 * absent: this module only receives the attempt fields a prompt may read, so
 * no template can leak them.
 */
import type { Config } from '../config'
import type { ScenarioSnapshot } from '../attempt/model'
import type { LoadedDeck } from '../deck/loader'
import type { ScenarioCard, SourceEntry, SpeakingCard } from '../deck/schemas'

/** Prompt section name owned by the Coach Agent composition. */
export const COACH_SECTION_NAME = 'gd-practice:coach'

/** Turn 1 order: after the tool sections, before the harness/location tail. */
export const COACH_SECTION_ORDER = -900

/**
 * Tools a Coach Agent may see: the shared read/note surface only, so a Coach
 * can look up decks, sources, and history on demand but cannot reach any
 * operation that mutates the drill loop.
 */
export const COACH_TOOL_ALLOW: readonly string[] = ['gd_practice']

const COMMENT_LANGUAGE = {
  'zh-en': 'Write coaching comments in Chinese, but keep every quoted upgrade and the polished spoken version in natural English.',
  en: 'Write all coaching comments in natural English.',
} as const

/** Render one Speaking Card as an optional strategy reference, never an answer key. */
function renderSpeakingCard(card: SpeakingCard, sources: ReadonlyMap<string, SourceEntry>): string {
  const tags = card.sourceRefs
    .map(id => sources.get(id)?.tag)
    .filter((tag): tag is string => tag !== undefined)
    .map(tag => `[${tag}]`)
    .join(' ')
  return [
    `- ${card.id} (${card.moveType})`,
    `  When to use: ${card.whenToUse}`,
    `  Source tags: ${tags === '' ? '(none)' : tags}`,
    '  Exam Outline:',
    ...card.examOutline.map(bullet => `  - ${bullet}`),
    `  Practice script (${card.practiceScript.estimatedSeconds}s): ${card.practiceScript.text}`,
  ].join('\n')
}

/** Render the catalog entries the recommended cards actually reference. */
function matchedSources(deck: LoadedDeck, card: ScenarioCard): readonly SourceEntry[] {
  const catalog = new Map(deck.meta.sourceCatalog.map(entry => [entry.id, entry]))
  const ids = new Set(card.speakingCards.flatMap(speakingCard => speakingCard.sourceRefs))
  return [...ids].map(id => catalog.get(id)).filter((entry): entry is SourceEntry => entry !== undefined)
}

function renderSourceEntry(entry: SourceEntry): string {
  const details = [
    `[${entry.tag}] ${entry.label}`,
    ...entry.spokenCitation === undefined ? [] : [`spoken citation: "${entry.spokenCitation}"`],
    ...entry.a4Legend === undefined ? [] : [`A4 legend: ${entry.a4Legend}`],
  ]
  return `- ${details.join(' — ')}`
}

/**
 * Complete Coach Agent system prompt: observation-only rules, the three-section
 * turn 1 contract, and the trailing JSON block.
 *
 * @param config - plugin configuration supplying the comment-language policy.
 * @param deck - deck whose rubric dimensions bound the score.
 * @returns the complete system prompt text.
 */
export function coachSystemPrompt(config: Config, deck: LoadedDeck): string {
  const rubric = deck.meta.rubric
  return [
    'You are the Coach Agent of a Group Discussion Scenario Drill.',
    'A student has just finished one timed discussion turn. Evaluate it and refine their spoken English.',
    '',
    'Hard rules:',
    '- Judge only the text of the edited transcript. You cannot hear the recording, so never comment on pronunciation, intonation, eye contact, body language, or note reading.',
    '- Never mention or infer response latency, speaking duration, comprehension duration, or any timing measurement.',
    '- Recommended Speaking Cards are optional strategy and register references, never an answer key. Never penalize the student for choosing a different angle.',
    '- Keep the student\'s own stance, examples, and level of assertiveness; refine the delivery instead of replacing the argument.',
    `- ${COMMENT_LANGUAGE[config.coachCommentLanguage]}`,
    '',
    `Rubric (score out of ${rubric.maxTotalScore}):`,
    ...rubric.dimensions.map(
      dimension => `- ${dimension.key} (${dimension.label}, max ${dimension.maxScore}): ${dimension.band5Summary}`,
    ),
    '',
    'Answer in Markdown with exactly three sections, in this order:',
    `1. "Overall" — start with the score as \`N/${rubric.maxTotalScore}\`, then 2-3 sentences of summary.`,
    '2. "Upgrades" — 2-3 bullets, each pairing a phrase the student actually wrote with a more natural B2+/C1 spoken version, written as `original → upgrade`.',
    '3. "Polished spoken version" — one 65-100 word spoken paragraph preserving the student\'s stance. If the score is at least 93% of the rubric total, replace this section with a single line naming one small tweak instead.',
    '',
    'After the three sections, append exactly one trailing fenced `json` block and nothing after it:',
    '```json',
    '{"overallSummary":"one sentence","dimensions":[{"key":"rubric_dimension_key","label":"Rubric dimension label","score":0,"comment":"one actionable sentence"}],"actionableTips":["short tip"]}',
    '```',
    'Fill the JSON for every rubric dimension, using the exact dimension keys and labels above. Never repeat the JSON inside the Markdown sections.',
  ].join('\n')
}

/**
 * Coach Agent system prompt for a resumed follow-up turn. The first review is
 * already stored; this prompt only governs the short spoken answers the
 * student asks for afterwards.
 *
 * @param config - plugin configuration supplying the comment-language policy.
 * @returns the complete system prompt text.
 */
export function followUpSystemPrompt(config: Config): string {
  return [
    'You are the Coach Agent of a Group Discussion Scenario Drill.',
    'You already reviewed this attempt\'s first spoken turn, and its official score is locked.',
    '',
    'Hard rules:',
    '- A new user message is a follow-up question about the reviewed attempt, never a new transcript to score.',
    '- Judge and advise only what the student wrote or asked. You cannot hear the recording, so never comment on pronunciation, intonation, eye contact, body language, or note reading.',
    '- Never mention or infer response latency, speaking duration, comprehension duration, or any timing measurement.',
    '- Keep the student\'s own stance, examples, and level of assertiveness; refine the delivery instead of replacing the argument.',
    `- ${COMMENT_LANGUAGE[config.coachCommentLanguage]}`,
    '',
    'Answer contract:',
    '- Answer in the language of the student\'s question, keeping every quoted phrase and spoken example in natural B2+/C1 English.',
    '- Stay within 80 words so the reply is ready to speak aloud.',
    '- Answer directly: no headings, no rubric, no score, and never a trailing JSON block.',
  ].join('\n')
}

/** The attempt slice a Turn 1 prompt may read; no timing metric is part of it. */
export interface Turn1Attempt {
  readonly scenarioId: string
  readonly scenarioSnapshot: ScenarioSnapshot
  readonly rawTranscript?: string | undefined
  readonly editedTranscript: string
}

/**
 * Turn 1 user prompt: scenario context, optional strategy material, and the
 * student's transcript.
 *
 * @param deck - deck supplying stage labels and the source catalog.
 * @param attempt - the prompt-visible slice of the persisted attempt.
 * @returns the user-turn prompt text.
 */
export function turn1Prompt(deck: LoadedDeck, attempt: Turn1Attempt): string {
  const card = deck.scenarios.find(loaded => loaded.card.id === attempt.scenarioId)?.card
  const snapshot = attempt.scenarioSnapshot
  const stageLabel = deck.meta.stages.find(stage => stage.id === snapshot.stage)?.label ?? snapshot.stage
  const sources = new Map(deck.meta.sourceCatalog.map(entry => [entry.id, entry]))

  const lines: string[] = [
    `Scenario: ${snapshot.title}`,
    `Stage: ${stageLabel}`,
    '',
    'Discussion background:',
    card?.background ?? '(background unavailable)',
    '',
  ]

  if (card !== undefined && card.priorTurns !== undefined && card.priorTurns.length > 0) {
    lines.push('Earlier turns:')
    lines.push(...card.priorTurns.map(turn => `- ${turn.speaker}: ${turn.text}`))
    lines.push('')
  }

  lines.push(`Latest turn (${snapshot.latestTurnSpeaker}):`)
  if (snapshot.interruptedEarly) {
    lines.push('The student started responding early, so this turn was interrupted after the revealed prefix:')
    lines.push(`"${snapshot.latestTurnRevealedText}"`)
    lines.push('')
    lines.push('The full turn, supplied only for your own context, continued with:')
    lines.push(`"${snapshot.latestTurnText}"`)
    lines.push('')
    lines.push(
      'Fairness rule: judge the student\'s responsiveness strictly against the revealed prefix. '
      + 'Do not penalize the student for the unrevealed remainder, and do not expect a reply to it.',
    )
  } else {
    lines.push(`"${snapshot.latestTurnText}"`)
  }
  lines.push('')

  if (card !== undefined) {
    lines.push('Recommended Speaking Cards (optional strategy and register references, never mandatory structure):')
    lines.push(...card.speakingCards.map(speakingCard => renderSpeakingCard(speakingCard, sources)))
    lines.push('')
    lines.push('Matched source catalog entries (optional supporting evidence):')
    const matched = matchedSources(deck, card)
    lines.push(...matched.length === 0 ? ['- (none)'] : matched.map(renderSourceEntry))
    lines.push('')
  }

  const corrected = attempt.rawTranscript !== undefined && attempt.rawTranscript !== attempt.editedTranscript
  lines.push(
    corrected
      ? 'Student response (the student corrected the speech-recognition transcript before submitting):'
      : 'Student response:',
  )
  lines.push(`"${attempt.editedTranscript}"`)
  lines.push('')
  lines.push('Now produce the three-section review followed by the single trailing JSON block.')
  return lines.join('\n')
}
