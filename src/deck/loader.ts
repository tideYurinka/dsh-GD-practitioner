/**
 * Read-only Scenario Deck loader. Every file is read through an injected
 * workspace source, so the DSH workspace backend (not `.gitignore`) decides
 * visibility. Parse, schema, language, and I/O failures are isolated per file:
 * one broken card never hides the valid cards beside it.
 */
import { JSON_SCHEMA, load } from 'js-yaml'
import { z } from 'zod'
import { findCjkCharacter } from './language'
import {
  A4SheetManifestSchema,
  ScenarioCardSchema,
  ScenarioDeckSchema,
  type A4SheetManifest,
  type ScenarioCard,
  type ScenarioDeck,
} from './schemas'
import type { DeckLoadWarning } from './view'

/** One direct child of a directory, with content-free metadata. */
export interface DeckSourceEntry {
  name: string
  type: 'file' | 'directory' | 'other'
}

/** The narrow filesystem seam the loader needs; implemented over `ctx.fs`. */
export interface DeckSource {
  stat(path: string): Promise<{ type: 'file' | 'directory' | 'other' } | undefined>
  listDir(path: string): Promise<readonly DeckSourceEntry[]>
  readText(path: string): Promise<string>
}

/** One validated Scenario Card and the file that supplied it. */
export interface LoadedScenario {
  file: string
  card: ScenarioCard
}

/** One validated deck with its load diagnostics and optional A4 manifest. */
export interface LoadedDeck {
  meta: ScenarioDeck
  dir: string
  scenarios: LoadedScenario[]
  warnings: DeckLoadWarning[]
  a4: A4SheetManifest | null
}

/** A full scan of the decks root: loadable decks plus diagnostics about skipped ones. */
export interface DeckCatalog {
  decks: LoadedDeck[]
  warnings: DeckLoadWarning[]
}

const SCENARIO_FILE_PATTERN = /\.ya?ml$/

/**
 * Load every Scenario Deck under one root directory.
 *
 * @param source - workspace-backed file access.
 * @param decksRoot - directory holding one child directory per deck.
 * @returns decks ordered by title, plus diagnostics for unreadable deck files.
 */
export async function loadDecks(source: DeckSource, decksRoot: string): Promise<DeckCatalog> {
  const root = decksRoot.replace(/[\\/]+$/, '')
  const warnings: DeckLoadWarning[] = []
  const rootInfo = await source.stat(root).catch(() => undefined)
  if (rootInfo?.type !== 'directory') {
    warnings.push({
      source: 'deck',
      code: 'io',
      file: root,
      message: `decks root "${root}" is not a readable directory`,
    })
    return { decks: [], warnings }
  }

  let entries: readonly DeckSourceEntry[]
  try {
    entries = await source.listDir(root)
  } catch (error: unknown) {
    warnings.push({ source: 'deck', code: 'io', file: root, message: messageOf(error) })
    return { decks: [], warnings }
  }

  const decks: LoadedDeck[] = []
  for (const entry of entries) {
    if (entry.type !== 'directory' || entry.name.startsWith('.')) continue
    const result = await readDeck(source, `${root}/${entry.name}`, entry.name)
    if ('warning' in result) warnings.push(result.warning)
    else decks.push(result.deck)
  }
  decks.sort((left, right) => left.meta.title.localeCompare(right.meta.title))
  return { decks, warnings }
}

async function readDeck(
  source: DeckSource,
  dir: string,
  entryName: string,
): Promise<{ deck: LoadedDeck } | { warning: DeckLoadWarning }> {
  const deckFile = `${dir}/deck.yaml`
  const relativeDeckFile = `${entryName}/deck.yaml`
  const deckText = await readOptionalFile(source, deckFile)
  if (deckText === undefined) {
    return {
      warning: {
        source: 'deck',
        code: 'io',
        file: relativeDeckFile,
        message: 'deck.yaml is missing or unreadable',
        deckId: entryName,
      },
    }
  }

  const parsed = parseYaml(deckText)
  if (!parsed.ok) {
    return {
      warning: {
        source: 'deck',
        code: 'yaml',
        file: relativeDeckFile,
        message: parsed.message,
        deckId: entryName,
      },
    }
  }
  const validated = ScenarioDeckSchema.safeParse(parsed.value)
  if (!validated.success) {
    return {
      warning: {
        source: 'deck',
        code: 'schema',
        file: relativeDeckFile,
        message: describeIssues(validated.error),
        deckId: entryName,
      },
    }
  }

  const meta = validated.data
  const warnings: DeckLoadWarning[] = []
  const scenarios = await readScenarios(source, dir, entryName, meta, warnings)
  const a4 = await readA4Manifest(source, dir, entryName, meta, warnings)
  return { deck: { meta, dir, scenarios, warnings, a4 } }
}

async function readScenarios(
  source: DeckSource,
  dir: string,
  relativeDir: string,
  deck: ScenarioDeck,
  warnings: DeckLoadWarning[],
): Promise<LoadedScenario[]> {
  const scenariosDir = `${dir}/scenarios`
  const info = await source.stat(scenariosDir).catch(() => undefined)
  if (info?.type !== 'directory') return []

  let entries: readonly DeckSourceEntry[]
  try {
    entries = await source.listDir(scenariosDir)
  } catch (error: unknown) {
    warnings.push({
      source: 'scenario',
      code: 'io',
      file: `${relativeDir}/scenarios`,
      message: messageOf(error),
      deckId: deck.id,
    })
    return []
  }

  const scenarios: LoadedScenario[] = []
  for (const entry of entries) {
    if (entry.type !== 'file' || !SCENARIO_FILE_PATTERN.test(entry.name) || entry.name.startsWith('.')) {
      continue
    }
    const relativeFile = `${relativeDir}/scenarios/${entry.name}`
    let text: string
    try {
      text = await source.readText(`${scenariosDir}/${entry.name}`)
    } catch (error: unknown) {
      warnings.push({
        source: 'scenario',
        code: 'io',
        file: relativeFile,
        message: messageOf(error),
        deckId: deck.id,
      })
      continue
    }

    const parsed = parseYaml(text)
    if (!parsed.ok) {
      warnings.push({
        source: 'scenario',
        code: 'yaml',
        file: relativeFile,
        message: parsed.message,
        deckId: deck.id,
      })
      continue
    }
    const scenarioId = scenarioIdOf(parsed.value)
    if (isStrictEnglish(deck)) {
      const offending = findCjkCharacter(text)
      if (offending !== undefined) {
        warnings.push({
          source: 'scenario',
          code: 'language',
          file: relativeFile,
          message: `scenario card contains CJK character "${offending}" but strictExamLanguage rejects CJK for cardLanguage "en"`,
          deckId: deck.id,
          ...scenarioId === undefined ? {} : { scenarioId },
        })
        continue
      }
    }

    const validated = ScenarioCardSchema.safeParse(parsed.value)
    if (!validated.success) {
      warnings.push({
        source: 'scenario',
        code: 'schema',
        file: relativeFile,
        message: describeIssues(validated.error),
        deckId: deck.id,
        ...scenarioId === undefined ? {} : { scenarioId },
      })
      continue
    }
    scenarios.push({ file: relativeFile, card: validated.data })
  }

  scenarios.sort((left, right) => left.card.order - right.card.order || left.card.id.localeCompare(right.card.id))
  return scenarios
}

async function readA4Manifest(
  source: DeckSource,
  dir: string,
  relativeDir: string,
  deck: ScenarioDeck,
  warnings: DeckLoadWarning[],
): Promise<A4SheetManifest | null> {
  const relativeFile = `${relativeDir}/a4-sheet.yaml`
  const text = await readOptionalFile(source, `${dir}/a4-sheet.yaml`)
  if (text === undefined) return null

  const parsed = parseYaml(text)
  if (!parsed.ok) {
    warnings.push({
      source: 'a4',
      code: 'yaml',
      file: relativeFile,
      message: parsed.message,
      deckId: deck.id,
    })
    return null
  }
  const validated = A4SheetManifestSchema.safeParse(parsed.value)
  if (!validated.success) {
    warnings.push({
      source: 'a4',
      code: 'schema',
      file: relativeFile,
      message: describeIssues(validated.error),
      deckId: deck.id,
    })
    return null
  }
  if (validated.data.deckId !== deck.id) {
    warnings.push({
      source: 'a4',
      code: 'schema',
      file: relativeFile,
      message: `A4 manifest belongs to deck "${validated.data.deckId}", not "${deck.id}"`,
      deckId: deck.id,
    })
    return null
  }
  return validated.data
}

function isStrictEnglish(deck: ScenarioDeck): boolean {
  return deck.strictExamLanguage && deck.cardLanguage === 'en'
}

function parseYaml(text: string): { ok: true; value: unknown } | { ok: false; message: string } {
  try {
    return { ok: true, value: load(text, { schema: JSON_SCHEMA }) }
  } catch (error: unknown) {
    return { ok: false, message: messageOf(error) }
  }
}

function scenarioIdOf(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const id = (value as Record<string, unknown>).id
  return typeof id === 'string' ? id : undefined
}

function describeIssues(error: z.ZodError): string {
  return error.issues
    .map(issue => `${issue.path.length === 0 ? '<root>' : issue.path.join('.')}: ${issue.message}`)
    .join('; ')
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

async function readOptionalFile(source: DeckSource, path: string): Promise<string | undefined> {
  const info = await source.stat(path).catch(() => undefined)
  if (info?.type !== 'file') return undefined
  return source.readText(path).catch(() => undefined)
}
