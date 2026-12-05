// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { ScenarioDrillView } from '../src/client/ScenarioDrillView.js'
import type { DrillTranslate, GdPracticePort, RemoteResultLike } from '../src/client/remote-port.js'
import { loadDecks } from '../src/host/deck-loader.js'
import type { DeckCatalog, ScenarioDetail } from '../src/shared/contract.js'
import en from '../locale/en.json'
import zh from '../locale/zh.json'
import { createFixtureWorkspace, createNodeDeckFs, type FixtureWorkspace } from './support/fixture-decks.js'

/** Translate through the real dictionaries so a missing key fails the assertion. */
function translator(locale: 'en' | 'zh'): DrillTranslate {
  const dictionary: Record<string, string> = locale === 'en' ? en.messages : zh.messages
  return (key, params) => {
    const template = dictionary[key] ?? key
    return template.replace(/\{(\w+)\}/gu, (match, name: string) => String(params?.[name] ?? match))
  }
}

const ok = <T,>(value: T): Promise<RemoteResultLike<T>> => Promise.resolve({ ok: true, value })

/** Port backed by the real loader output of the repository fixture. */
interface FixturePort extends GdPracticePort {
  reloads: number
}

function fixturePort(catalog: DeckCatalog, details: Map<string, ScenarioDetail>): FixturePort {
  const port: FixturePort = {
    reloads: 0,
    listDecks: () => ok(catalog),
    reloadDecks: () => {
      port.reloads += 1
      return ok(catalog)
    },
    getScenarioDetail: (deckId, scenarioId) => ok(details.get(`${deckId}/${scenarioId}`) ?? null),
  }
  return port
}

let workspace: FixtureWorkspace
let catalog: DeckCatalog
let details: Map<string, ScenarioDetail>

beforeEach(async () => {
  workspace = await createFixtureWorkspace()
  const loaded = await loadDecks(workspace.root, createNodeDeckFs())
  catalog = loaded.catalog
  details = new Map()
  for (const [deckId, deck] of loaded.decks) {
    for (const [scenarioId, detail] of deck.scenarios) details.set(`${deckId}/${scenarioId}`, detail)
  }
})

afterEach(async () => {
  cleanup()
  await workspace.dispose()
})

describe('Scenario Drill view', () => {
  it('opens on the fixture deck with the stage tree and the first scenario', async () => {
    render(<ScenarioDrillView t={translator('en')} port={fixturePort(catalog, details)} />)

    expect(await screen.findByRole('heading', { name: 'Stage 1: Critical Text Evaluation' })).toBeDefined()
    expect(screen.getByRole('heading', { name: 'Stage 2: Applied Extension' })).toBeDefined()
    expect(screen.getByRole('button', { name: /Opening summary on bus fleet turnaround bottlenecks/ })).toBeDefined()
    expect(screen.getByRole('button', { name: /Challenging an overstated fast-charging efficiency claim/ })).toBeDefined()

    expect(screen.getByRole('combobox', { name: 'Scenario deck' })).toBeDefined()
    expect((screen.getByRole('combobox', { name: 'Scenario deck' }) as HTMLSelectElement).value).toBe('sample-deck')
    expect(screen.getByRole('button', { name: 'Reload decks' })).toBeDefined()

    const opening = await screen.findByTestId('gd-detail')
    expect(opening.textContent).toContain('Stage 1 has just begun.')
    expect(opening.textContent).toContain(
      'Let us open Stage 1 by identifying the main operational trade-off',
    )
    expect(opening.textContent).toContain('No prior turns.')
  })

  it('keeps Mock Discussion as a disabled placeholder beside the active mode', async () => {
    render(<ScenarioDrillView t={translator('en')} port={fixturePort(catalog, details)} />)

    const mock = screen.getByRole('button', { name: 'Mock Discussion' }) as HTMLButtonElement
    expect(mock.disabled).toBe(true)
    expect(screen.getByRole('button', { name: 'Scenario Drill' }).getAttribute('aria-pressed')).toBe('true')
    await screen.findByTestId('gd-detail')
  })

  it('renders a scenario Speaking Card with source tags, A4 badge, outline, and script', async () => {
    render(<ScenarioDrillView t={translator('en')} port={fixturePort(catalog, details)} />)

    fireEvent.click(await screen.findByRole('button', {
      name: /Challenging an overstated fast-charging efficiency claim/,
    }))

    await waitFor(() => {
      expect(screen.getByTestId('gd-detail').textContent).toContain('challenge_politely')
    })
    const cards = screen.getAllByTestId('gd-speaking-card')
    expect(cards).toHaveLength(2)

    const first = cards[0]
    expect(first?.textContent).toContain('@ Peer dismisses swap outright -> [~] Narrow scope with peak-load data')
    expect(first?.textContent).toContain('[A]')
    expect(first?.textContent).toContain('[B]')
    expect(first?.textContent).toContain('[1]')
    expect(first?.textContent).toContain('Concede [B] fast-charging fit for strong-grid central hubs')
    expect(first?.textContent).toContain('That is a fair point for central hubs where Report B shows strong grid capacity.')
    expect(first?.textContent).toContain('About 46s')
    expect(first?.querySelector('[data-testid="gd-a4-badge"]')).not.toBeNull()

    expect(screen.getByTestId('gd-detail').textContent).toContain(
      'Suburban routes have longer layovers, so maybe charging speed matters less there.',
    )
  })

  it('reads the deck again from the Host when reload is pressed', async () => {
    const port = fixturePort(catalog, details)
    render(<ScenarioDrillView t={translator('en')} port={port} />)

    await screen.findByTestId('gd-detail')
    await waitFor(() => { expect(port.reloads).toBe(0) })

    fireEvent.click(screen.getByRole('button', { name: 'Reload decks' }))
    await waitFor(() => { expect(port.reloads).toBe(1) })
    expect(await screen.findByTestId('gd-detail')).toBeDefined()
  })

  it('surfaces load warnings while keeping the valid cards browsable', async () => {
    const warned: DeckCatalog = {
      ...catalog,
      warnings: [{
        deckId: 'sample-deck',
        file: 'sample-deck/scenarios/sc-03-broken.yaml',
        scenarioId: 'sc-03-broken',
        code: 'yaml_parse',
        message: 'unexpected end of the stream within a flow collection',
      }],
    }
    render(<ScenarioDrillView t={translator('en')} port={fixturePort(warned, details)} />)

    expect((await screen.findByTestId('gd-warning-chip')).textContent).toBe('1 load warning(s)')
    expect(screen.getByTestId('gd-tree').textContent).toContain('sample-deck/scenarios/sc-03-broken.yaml')
    expect(screen.getByTestId('gd-tree').textContent).toContain('unexpected end of the stream')
    expect(screen.getByRole('button', { name: /Opening summary on bus fleet turnaround bottlenecks/ })).toBeDefined()
  })

  it('follows the active locale without remounting', async () => {
    const port = fixturePort(catalog, details)
    const { rerender } = render(<ScenarioDrillView t={translator('en')} port={port} />)
    await screen.findByTestId('gd-detail')
    expect(screen.getByRole('button', { name: 'Mock Discussion' })).toBeDefined()

    rerender(<ScenarioDrillView t={translator('zh')} port={port} />)

    expect(screen.getByRole('button', { name: '模拟讨论' })).toBeDefined()
    expect(screen.getByRole('button', { name: '重新读取' })).toBeDefined()
    expect(screen.getByText('情景背景')).toBeDefined()
    expect(screen.getByTestId('gd-detail').textContent).toContain('Stage 1 has just begun.')
  })

  it('names the decks root when it holds no deck', async () => {
    render(<ScenarioDrillView t={translator('en')} port={fixturePort({ ...catalog, decks: [], warnings: [] }, details)} />)

    expect(await screen.findByText(/No Scenario Deck found under .*local-prep/)).toBeDefined()
  })

  it('reports a failed deck listing instead of an endless loading state', async () => {
    const failing: GdPracticePort = {
      listDecks: () => Promise.resolve({ ok: false, error: { message: 'carrier stopped' } }),
      reloadDecks: () => Promise.resolve({ ok: false, error: { message: 'carrier stopped' } }),
      getScenarioDetail: () => Promise.resolve({ ok: true, value: null }),
    }
    render(<ScenarioDrillView t={translator('en')} port={failing} />)

    expect(await screen.findByText('Could not read Scenario Decks: carrier stopped')).toBeDefined()
  })

  it('explains that the Host namespace is unavailable in this window', () => {
    render(<ScenarioDrillView t={translator('en')} port={undefined} />)

    expect(screen.getByText('Scenario Drill data is unavailable in this window.')).toBeDefined()
    expect((screen.getByRole('button', { name: 'Reload decks' }) as HTMLButtonElement).disabled).toBe(true)
  })
})
