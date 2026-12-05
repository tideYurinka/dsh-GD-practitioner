/**
 * Read-only Scenario Deck loader. Every file is read and validated exactly as
 * authored on disk (`local-prep/<deck-id>/...`), and one broken file never
 * blocks the cards around it: the failure becomes a per-file warning while the
 * valid cards stay browsable.
 */
import { join } from 'node:path'

import { load as parseYaml } from 'js-yaml'

import type {
  DeckCatalog,
  DeckLoadWarning,
  DeckSummary,
  ScenarioDetail,
  SourceEntryView,
} from '../shared/contract.js'
import {
  a4SheetSchema,
  describeValidationError,
  scenarioCardSchema,
  type ScenarioCard,
  scenarioDeckSchema,
  type ScenarioDeck,
  type A4Sheet,
} from './schemas.js'

/** The deck definition file inside one deck directory. */
export const DECK_FILE = 'deck.yaml'
/** The per-scenario directory inside one deck directory. */
export const SCENARIOS_DIR = 'scenarios'
/** The optional single-sided A4 manifest inside one deck directory. */
export const A4_FILE = 'a4-sheet.yaml'

/** One entry of a listed directory, as the loader needs it. */
export interface DeckDirEntry {
  name: string
  kind: 'file' | 'directory' | 'other'
}

/** Just enough filesystem to load decks; the Host adapter binds `ctx.fs`. */
export interface DeckFs {
  listDir(path: string): Promise<DeckDirEntry[]>
  readText(path: string): Promise<string>
}

/** A loaded deck, retained so scenario details never re-read the disk. */
export interface LoadedDeck {
  deck: ScenarioDeck
  summary: DeckSummary
  scenarios: Map<string, ScenarioDetail>
}

/** Result of one full scan of the decks root. */
export interface DeckLoadResult {
  catalog: DeckCatalog
  decks: Map<string, LoadedDeck>
}

/** CJK ranges rejected when a deck declares strict English exam language. */
const CJK = /[\u2E80-\u2EFF\u3000-\u303F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/u

/** Whether any CJK character appears anywhere in a parsed card. */
function containsCjk(card: ScenarioCard): boolean {
  return CJK.test(JSON.stringify(card))
}

function toDisplayPath(...parts: string[]): string {
  return parts.join('/')
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** List a directory, treating a missing or unreadable directory as empty. */
async function listOrEmpty(fs: DeckFs, path: string): Promise<DeckDirEntry[]> {
  try {
    return await fs.listDir(path)
  } catch {
    return []
  }
}

function isYamlFile(entry: DeckDirEntry): boolean {
  return entry.kind === 'file' && /\.ya?ml$/i.test(entry.name)
}

function resolveSourceRefs(deck: ScenarioDeck, ids: readonly string[]): SourceEntryView[] {
  const resolved: SourceEntryView[] = []
  for (const id of ids) {
    const entry = deck.sourceCatalog.find(source => source.id === id)
    if (entry === undefined) continue
    resolved.push({
      id: entry.id,
      tag: entry.tag,
      kind: entry.kind,
      label: entry.label,
      ...(entry.spokenCitation === undefined ? {} : { spokenCitation: entry.spokenCitation }),
      ...(entry.a4Legend === undefined ? {} : { a4Legend: entry.a4Legend }),
    })
  }
  return resolved
}

function toDetail(
  deck: ScenarioDeck,
  card: ScenarioCard,
  a4CardIds: ReadonlySet<string>,
): ScenarioDetail {
  return {
    deckId: deck.id,
    id: card.id,
    order: card.order,
    title: card.title,
    stage: card.stage,
    sourcePerspective: card.sourcePerspective,
    likelihood: card.likelihood,
    ...(card.likelihoodReason === undefined ? {} : { likelihoodReason: card.likelihoodReason }),
    background: card.background,
    priorTurns: (card.priorTurns ?? []).map(turn => ({ speaker: turn.speaker, text: turn.text })),
    latestTurn: { speaker: card.latestTurn.speaker, text: card.latestTurn.text },
    speakingCards: card.speakingCards.map(speakingCard => ({
      id: speakingCard.id,
      moveType: speakingCard.moveType,
      whenToUse: speakingCard.whenToUse,
      sourceRefs: resolveSourceRefs(deck, speakingCard.sourceRefs),
      examOutline: [...speakingCard.examOutline],
      practiceScript: {
        text: speakingCard.practiceScript.text,
        estimatedSeconds: speakingCard.practiceScript.estimatedSeconds,
      },
      includedInA4: a4CardIds.has(speakingCard.id),
    })),
  }
}

/** Read the optional A4 manifest; a missing manifest is not a warning. */
async function loadA4(
  fs: DeckFs,
  deckDir: string,
  deckId: string,
  warnings: DeckLoadWarning[],
): Promise<ReadonlySet<string>> {
  const path = join(deckDir, A4_FILE)
  let text: string
  try {
    text = await fs.readText(path)
  } catch {
    return new Set()
  }
  let parsed: unknown
  try {
    parsed = parseYaml(text)
  } catch (error: unknown) {
    warnings.push({
      deckId,
      file: toDisplayPath(deckId, A4_FILE),
      code: 'a4_invalid',
      message: messageOf(error),
    })
    return new Set()
  }
  const result = a4SheetSchema.safeParse(parsed)
  if (!result.success) {
    warnings.push({
      deckId,
      file: toDisplayPath(deckId, A4_FILE),
      code: 'a4_invalid',
      message: describeValidationError(result.error),
    })
    return new Set()
  }
  const sheet: A4Sheet = result.data
  return new Set(sheet.sections.flatMap(section => section.speakingCardIds))
}

async function loadDeck(
  fs: DeckFs,
  root: string,
  dirName: string,
  warnings: DeckLoadWarning[],
): Promise<LoadedDeck | undefined> {
  const deckDir = join(root, dirName)
  const deckFile = toDisplayPath(dirName, DECK_FILE)
  let deckText: string
  try {
    deckText = await fs.readText(join(deckDir, DECK_FILE))
  } catch {
    // A directory without a readable deck definition is not a deck; it is not a load warning.
    return undefined
  }

  let deckValue: unknown
  try {
    deckValue = parseYaml(deckText)
  } catch (error: unknown) {
    warnings.push({ deckId: dirName, file: deckFile, code: 'yaml_parse', message: messageOf(error) })
    return undefined
  }

  const deckResult = scenarioDeckSchema.safeParse(deckValue)
  if (!deckResult.success) {
    warnings.push({
      deckId: dirName,
      file: deckFile,
      code: 'deck_invalid',
      message: describeValidationError(deckResult.error),
    })
    return undefined
  }

  const deck = deckResult.data
  const a4CardIds = await loadA4(fs, deckDir, deck.id, warnings)
  const scenarios = new Map<string, ScenarioDetail>()
  const scenarioRefs: DeckSummary['scenarios'] = []

  const scenarioDir = join(deckDir, SCENARIOS_DIR)
  const entries = (await listOrEmpty(fs, scenarioDir))
    .filter(isYamlFile)
    .sort((left, right) => left.name.localeCompare(right.name))

  for (const entry of entries) {
    const file = toDisplayPath(deck.id, SCENARIOS_DIR, entry.name)
    let text: string
    try {
      text = await fs.readText(join(scenarioDir, entry.name))
    } catch (error: unknown) {
      warnings.push({ deckId: deck.id, file, code: 'yaml_parse', message: messageOf(error) })
      continue
    }

    let value: unknown
    try {
      value = parseYaml(text)
    } catch (error: unknown) {
      const scenarioId = /id:\s*([a-z0-9][a-z0-9-]*)/.exec(text)?.[1]
      warnings.push({
        deckId: deck.id,
        file,
        ...(scenarioId === undefined ? {} : { scenarioId }),
        code: 'yaml_parse',
        message: messageOf(error),
      })
      continue
    }

    const cardResult = scenarioCardSchema.safeParse(value)
    if (!cardResult.success) {
      warnings.push({
        deckId: deck.id,
        file,
        code: 'schema_invalid',
        message: describeValidationError(cardResult.error),
      })
      continue
    }

    const card = cardResult.data
    if (deck.strictExamLanguage && deck.cardLanguage === 'en' && containsCjk(card)) {
      warnings.push({
        deckId: deck.id,
        file,
        scenarioId: card.id,
        code: 'strict_language',
        message: `deck declares cardLanguage 'en' with strictExamLanguage, but ${card.id} contains CJK characters`,
      })
      continue
    }

    const detail = toDetail(deck, card, a4CardIds)
    scenarios.set(card.id, detail)
    scenarioRefs.push({
      id: card.id,
      order: card.order,
      title: card.title,
      stage: card.stage,
      likelihood: card.likelihood,
    })
  }

  scenarioRefs.sort((left, right) => left.order - right.order || left.id.localeCompare(right.id))

  const summary: DeckSummary = {
    id: deck.id,
    title: deck.title,
    cardLanguage: deck.cardLanguage,
    strictExamLanguage: deck.strictExamLanguage,
    stages: deck.stages.map(stage => ({
      id: stage.id,
      label: stage.label,
      description: stage.description,
      ...(stage.targetDurationMinutes === undefined ? {} : { targetDurationMinutes: stage.targetDurationMinutes }),
    })),
    scenarios: scenarioRefs,
    rubric: { maxTotalScore: deck.rubric.maxTotalScore },
  }

  return { deck, summary, scenarios }
}

/**
 * Scan one decks root and validate every deck it holds.
 * @param root - decks root, already resolved to a host path.
 * @param fs - filesystem the decks are read from.
 * @returns the browser-facing catalog plus the loaded decks for detail lookups.
 */
export async function loadDecks(root: string, fs: DeckFs): Promise<DeckLoadResult> {
  const warnings: DeckLoadWarning[] = []
  const decks = new Map<string, LoadedDeck>()
  const entries = (await listOrEmpty(fs, root))
    .filter(entry => entry.kind === 'directory')
    .sort((left, right) => left.name.localeCompare(right.name))

  for (const entry of entries) {
    const loaded = await loadDeck(fs, root, entry.name, warnings)
    if (loaded !== undefined) decks.set(loaded.deck.id, loaded)
  }

  const catalog: DeckCatalog = {
    decksRoot: root,
    decks: [...decks.values()].map(loaded => loaded.summary),
    warnings,
  }
  return { catalog, decks }
}
