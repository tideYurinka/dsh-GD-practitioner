import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { loadDecks, type DeckLoadResult } from '../src/host/deck-loader.js'
import type { ScenarioDetail } from '../src/shared/contract.js'
import {
  createFixtureWorkspace,
  createNodeDeckFs,
  removeFixturePath,
  writeFixtureFile,
  type FixtureWorkspace,
} from './support/fixture-decks.js'

const fs = createNodeDeckFs()

let workspace: FixtureWorkspace
let result: DeckLoadResult

async function load(): Promise<DeckLoadResult> {
  return loadDecks(workspace.root, fs)
}

function detail(loaded: DeckLoadResult, scenarioId: string): ScenarioDetail {
  const found = loaded.decks.get('sample-deck')?.scenarios.get(scenarioId)
  if (found === undefined) throw new Error(`scenario ${scenarioId} was not loaded`)
  return found
}

beforeEach(async () => {
  workspace = await createFixtureWorkspace()
  result = await load()
})

afterEach(async () => {
  await workspace.dispose()
})

describe('Scenario Deck loading', () => {
  it('loads both scenarios with their stages and the rubric scale', () => {
    expect(result.catalog.decks).toHaveLength(1)
    const deck = result.catalog.decks[0]
    expect(deck?.id).toBe('sample-deck')
    expect(deck?.title).toBe('Sample Engineering Discussion Deck (Synthetic Fixture)')
    expect(deck?.cardLanguage).toBe('en')
    expect(deck?.strictExamLanguage).toBe(true)
    expect(deck?.stages.map(stage => stage.id)).toEqual(['stage1', 'stage2'])
    // The tree scales its score icons against this, never a hardcoded maximum.
    expect(deck?.rubric).toEqual({ maxTotalScore: 15 })
    expect(deck?.scenarios.map(scenario => scenario.id)).toEqual([
      'sc-01-opening-summary',
      'sc-02-challenge-assumption',
    ])
    expect(result.catalog.warnings).toEqual([])
  })

  it('exposes all four Speaking Cards unchanged, including the A4 manifest selection', () => {
    const opening = detail(result, 'sc-01-opening-summary')
    const challenge = detail(result, 'sc-02-challenge-assumption')
    expect([...opening.speakingCards, ...challenge.speakingCards].map(card => card.id)).toEqual([
      'sc-01-open-frame',
      'sc-01-open-probe',
      'sc-02-polite-counter-ext',
      'sc-02-packet-fallback',
    ])

    const frame = opening.speakingCards[0]
    expect(frame?.moveType).toBe('open_summary')
    expect(frame?.whenToUse).toBe('@ Stage 1 start -> [+] Frame core trade-off & invite peer metric')
    expect(frame?.examOutline).toEqual([
      '[M] Core tension: bus turnaround speed vs depot grid upgrades',
      '[A] Modular swap option: off-peak pack charging + lower transformer load',
      '=> Ask: priority metric (uptime vs grid cost)?',
    ])
    expect(frame?.practiceScript.estimatedSeconds).toBe(38)
    expect(frame?.practiceScript.text.startsWith('To kick off Stage 1, the main reading centers')).toBe(true)
    expect(frame?.includedInA4).toBe(true)

    const probe = opening.speakingCards[1]
    expect(probe?.includedInA4).toBe(false)
  })

  it('resolves the static sourceCatalog tags without renumbering', () => {
    const challenge = detail(result, 'sc-02-challenge-assumption')
    const counter = challenge.speakingCards[0]
    expect(counter?.sourceRefs.map(ref => ref.tag)).toEqual(['A', 'B', '1'])
    expect(counter?.sourceRefs.map(ref => ref.id)).toEqual(['src-a', 'src-b', 'ext-1'])
    expect(counter?.sourceRefs[2]?.label).toBe('Synthetic Municipal Fleet Reliability Benchmark 2024')
    expect(counter?.sourceRefs[2]?.spokenCitation).toBe('the 2024 municipal fleet reliability benchmark')
    expect(counter?.sourceRefs[2]?.a4Legend).toContain('8 min swap vs 42 min fast-charge turnaround')
    expect(counter?.sourceRefs[0]?.a4Legend).toBeUndefined()
    expect(counter?.includedInA4).toBe(true)
    expect(challenge.speakingCards[1]?.includedInA4).toBe(true)

    const opening = detail(result, 'sc-01-opening-summary')
    expect(opening.speakingCards[0]?.sourceRefs.map(ref => ref.tag)).toEqual(['M', 'A'])
  })

  it('keeps prior and latest turns as authored', () => {
    const challenge = detail(result, 'sc-02-challenge-assumption')
    expect(challenge.priorTurns).toEqual([
      { speaker: 'Peer A', text: 'Suburban routes have longer layovers, so maybe charging speed matters less there.' },
    ])
    expect(challenge.latestTurn.speaker).toBe('Peer B')
    expect(challenge.stage).toBe('stage2')
    expect(challenge.likelihood).toBe(4)
  })
})

describe('Scenario Deck load warnings', () => {
  it('isolates a malformed YAML card and keeps the valid cards browsable', async () => {
    await writeFixtureFile(
      workspace.deckDir,
      'scenarios/sc-03-broken.yaml',
      'id: sc-03-broken\norder: [unclosed\n',
    )
    const reloaded = await load()

    expect(reloaded.catalog.decks[0]?.scenarios.map(scenario => scenario.id)).toEqual([
      'sc-01-opening-summary',
      'sc-02-challenge-assumption',
    ])
    expect(reloaded.catalog.warnings).toHaveLength(1)
    expect(reloaded.catalog.warnings[0]).toMatchObject({
      deckId: 'sample-deck',
      file: 'sample-deck/scenarios/sc-03-broken.yaml',
      scenarioId: 'sc-03-broken',
      code: 'yaml_parse',
    })
  })

  it('rejects a CJK card while strict exam language is on and keeps the rest', async () => {
    await writeFixtureFile(
      workspace.deckDir,
      'scenarios/sc-03-cjk.yaml',
      [
        'id: sc-03-cjk',
        'order: 3',
        'title: "中文标题"',
        'stage: stage1',
        'sourcePerspective: open',
        'likelihood: 3',
        'background: "背景说明"',
        'latestTurn:',
        '  speaker: "Peer A"',
        '  text: "Turn text."',
        'speakingCards:',
        '  - id: sc-03-card',
        '    moveType: open_summary',
        '    whenToUse: "@ any turn -> [+] Frame the point"',
        '    sourceRefs:',
        '      - main-text',
        '    examOutline:',
        '      - "[M] Outline point"',
        '    practiceScript:',
        '      text: "Spoken reference."',
        '      estimatedSeconds: 20',
        '',
      ].join('\n'),
    )
    const reloaded = await load()

    expect(reloaded.catalog.decks[0]?.scenarios.map(scenario => scenario.id)).toEqual([
      'sc-01-opening-summary',
      'sc-02-challenge-assumption',
    ])
    expect(reloaded.catalog.warnings).toHaveLength(1)
    expect(reloaded.catalog.warnings[0]).toMatchObject({
      deckId: 'sample-deck',
      file: 'sample-deck/scenarios/sc-03-cjk.yaml',
      scenarioId: 'sc-03-cjk',
      code: 'strict_language',
    })
  })

  it('reports a schema-invalid card without dropping its siblings', async () => {
    await writeFixtureFile(
      workspace.deckDir,
      'scenarios/sc-03-invalid.yaml',
      [
        'id: sc-03-invalid',
        'order: 3',
        'title: "Missing speaking cards"',
        'stage: stage1',
        'sourcePerspective: peer',
        'likelihood: 2',
        'background: "A background."',
        'latestTurn:',
        '  speaker: "Peer A"',
        '  text: "Turn text."',
        'speakingCards: []',
        '',
      ].join('\n'),
    )
    const reloaded = await load()

    expect(reloaded.catalog.decks[0]?.scenarios).toHaveLength(2)
    expect(reloaded.catalog.warnings[0]).toMatchObject({
      code: 'schema_invalid',
      file: 'sample-deck/scenarios/sc-03-invalid.yaml',
    })
  })

  it('degrades to an empty A4 badge set when the manifest is missing', async () => {
    await removeFixturePath(workspace.deckDir, 'a4-sheet.yaml')
    const reloaded = await load()

    const cards = [
      ...detail(reloaded, 'sc-01-opening-summary').speakingCards,
      ...detail(reloaded, 'sc-02-challenge-assumption').speakingCards,
    ]
    expect(reloaded.catalog.warnings).toEqual([])
    expect(cards.every(card => card.includedInA4 === false)).toBe(true)
  })

  it('reports an unreadable A4 manifest and badge cards as excluded', async () => {
    await writeFixtureFile(workspace.deckDir, 'a4-sheet.yaml', 'deckId: [broken\n')
    const reloaded = await load()

    expect(reloaded.catalog.warnings[0]).toMatchObject({
      code: 'a4_invalid',
      file: 'sample-deck/a4-sheet.yaml',
    })
    expect(detail(reloaded, 'sc-01-opening-summary').speakingCards[0]?.includedInA4).toBe(false)
  })

  it('reports a broken deck file and still loads the other decks', async () => {
    await writeFixtureFile(workspace.root, 'broken-deck/deck.yaml', 'id: [unclosed\n')
    const reloaded = await load()

    expect(reloaded.catalog.decks.map(deck => deck.id)).toEqual(['sample-deck'])
    expect(reloaded.catalog.warnings[0]).toMatchObject({
      deckId: 'broken-deck',
      file: 'broken-deck/deck.yaml',
      code: 'yaml_parse',
    })
  })
})

describe('Scenario Deck root handling', () => {
  it('returns an empty catalog when the decks root does not exist', async () => {
    const missing = await loadDecks(`${workspace.root}-missing`, fs)
    expect(missing.catalog.decks).toEqual([])
    expect(missing.catalog.warnings).toEqual([])
  })

  it('keeps the resolved decks root in the catalog', async () => {
    expect(result.catalog.decksRoot).toBe(workspace.root)
  })
})

describe('Scenario Deck schema parity', () => {
  it('rejects a card whose source references repeat, as the JSON Schema requires', async () => {
    await writeFixtureFile(
      workspace.deckDir,
      'scenarios/sc-03-duplicate-refs.yaml',
      [
        'id: sc-03-duplicate-refs',
        'order: 3',
        'title: "Duplicate source references"',
        'stage: stage1',
        'sourcePerspective: peer',
        'likelihood: 2',
        'background: "A background."',
        'latestTurn:',
        '  speaker: "Peer A"',
        '  text: "Turn text."',
        'speakingCards:',
        '  - id: sc-03-card',
        '    moveType: open_summary',
        '    whenToUse: "@ any turn -> [+] Frame the point"',
        '    sourceRefs:',
        '      - main-text',
        '      - main-text',
        '    examOutline:',
        '      - "[M] Outline point"',
        '    practiceScript:',
        '      text: "Spoken reference."',
        '      estimatedSeconds: 20',
        '',
      ].join('\n'),
    )
    const reloaded = await load()

    expect(reloaded.catalog.decks[0]?.scenarios).toHaveLength(2)
    expect(reloaded.catalog.warnings[0]).toMatchObject({
      code: 'schema_invalid',
      file: 'sample-deck/scenarios/sc-03-duplicate-refs.yaml',
    })
    expect(reloaded.catalog.warnings[0]?.message).toContain('items must be unique')
  })
})
