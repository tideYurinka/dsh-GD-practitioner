// @vitest-environment jsdom
/**
 * Client seam: `<ScenarioDrillView />` driven by the real synthetic deck files
 * through the same projections the Host serves, with no browser Remote carrier.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { cp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ScenarioDrillView } from '../src/client/ScenarioDrillView'
import { en, NS, zh, type ViewKey } from '../src/client/locale'
import type { GdPracticeApi } from '../src/client/api'
import { fileBackedApi, remoteBackedApi } from './helpers/fixture'
import { createWorkspace, type TestWorkspace } from './helpers/workspace'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

function translator(dictionary: Record<ViewKey, string>): PropsLocale<typeof NS>['t'] {
  return (key, params) => (dictionary[key as ViewKey] ?? key).replace(/\{(\w+)\}/g, (_match, name: string) =>
    String(params?.[name] ?? ''))
}

const enT = translator(en)
const zhT = translator(zh)

describe('Scenario Drill browse view', () => {
  let workspace: TestWorkspace | undefined

  afterEach(async () => {
    await workspace?.cleanup()
    workspace = undefined
  })

  async function mountView(api?: GdPracticeApi): Promise<{ api: GdPracticeApi; mountCount: () => number }> {
    workspace = await createWorkspace()
    const backing = api ?? fileBackedApi(workspace.root, workspace.decksRoot)
    const remote = remoteBackedApi(backing)
    render(<ScenarioDrillView sessionId="test-session" api={remote.api} t={enT} />)
    return { api: backing, mountCount: remote.mountCount }
  }

  it('renders the drill workspace and reveals the card content through the drill loop', async () => {
    const { mountCount } = await mountView()

    expect(screen.getByRole('button', { name: 'Scenario Drill' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Mock Discussion' })).toBeDisabled()
    await waitFor(() => { expect(screen.getByLabelText('Scenario Deck')).toHaveValue('sample-deck') })
    await screen.findByRole('heading', {
      level: 2,
      name: 'Opening summary on bus fleet turnaround bottlenecks',
    })
    vi.useFakeTimers()

    expect(screen.getByRole('heading', { level: 3, name: 'Stage 1: Critical Text Evaluation' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 3, name: 'Stage 2: Applied Extension' })).toBeInTheDocument()
    expect(screen.getByRole('heading', {
      level: 2,
      name: 'Opening summary on bus fleet turnaround bottlenecks',
    })).toBeInTheDocument()
    expect(screen.getByText(/Stage 1 has just begun/)).toBeInTheDocument()
    expect(screen.queryByText(/main operational trade-off/)).not.toBeInTheDocument()
    expect(screen.queryByText('open_summary')).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId('gd-primary'))
    fireEvent.click(screen.getByRole('button', { name: 'Skip reveal' }))
    expect(screen.getByText(/main operational trade-off/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Speaking Cards (2)' }))
    expect(screen.getByText('open_summary')).toBeInTheDocument()
    expect(screen.getByText('@ Stage 1 start -> [+] Frame core trade-off & invite peer metric')).toBeInTheDocument()
    expect(screen.getAllByText('[M]')).not.toHaveLength(0)
    expect(screen.getAllByText('[A]')).not.toHaveLength(0)
    expect(screen.getByText('[M] Core tension: bus turnaround speed vs depot grid upgrades')).toBeInTheDocument()
    expect(screen.getAllByText('On A4 sheet')).toHaveLength(1)

    fireEvent.click(screen.getAllByRole('button', { name: 'Show practice script' })[0] as HTMLElement)
    expect(screen.getByText(/To kick off Stage 1, the main reading centers on a clear operational trade-off/)).toBeInTheDocument()
    expect(screen.getAllByText(/Practice script/).some(element => element.textContent === 'Practice script · 38s')).toBe(true)
    expect(mountCount()).toBe(1)
  })

  it('switches scenarios and exposes every resolved tag with A4 badges', async () => {
    await mountView()
    const user = userEvent.setup()

    await user.click(await screen.findByRole('button', { name: /Challenging an overstated fast-charging/ }))

    expect(await screen.findByRole('heading', {
      level: 2,
      name: 'Challenging an overstated fast-charging efficiency claim',
    })).toBeInTheDocument()
    expect(screen.getByText('Peer A')).toBeInTheDocument()
    expect(screen.queryByText(/Peer B/)).not.toBeInTheDocument()

    vi.useFakeTimers()
    fireEvent.click(screen.getByTestId('gd-primary'))
    fireEvent.click(screen.getByRole('button', { name: 'Skip reveal' }))
    expect(screen.getByText(/Peer B/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Speaking Cards (2)' }))
    expect(screen.getByText('challenge_politely')).toBeInTheDocument()
    expect(screen.getByText('bridge_perspective')).toBeInTheDocument()
    for (const tag of ['[M]', '[A]', '[B]', '[1]']) expect(screen.getAllByText(tag).length).toBeGreaterThan(0)
    expect(screen.getAllByText('On A4 sheet')).toHaveLength(2)

    fireEvent.click(screen.getAllByRole('button', { name: 'Show practice script' })[0] as HTMLElement)
    expect(screen.getByText(/eight-minute swap/)).toBeInTheDocument()
  })

  it('switches decks from the control bar', async () => {
    await mountView()
    const secondDeck = join(workspace?.root ?? '', 'decks/second-deck')
    await cp(join(workspace?.root ?? '', 'decks/sample-deck'), secondDeck, { recursive: true })
    const deckFile = join(secondDeck, 'deck.yaml')
    await writeFile(deckFile, (await readFile(deckFile, 'utf8'))
      .replace('id: sample-deck', 'id: second-deck')
      .replace('Sample Engineering Discussion Deck (Synthetic Fixture)', 'Second Synthetic Deck'))
    const scenarioFile = join(secondDeck, 'scenarios/sc-01-opening-summary.yaml')
    await writeFile(scenarioFile, (await readFile(scenarioFile, 'utf8'))
      .replace('Opening summary on bus fleet turnaround bottlenecks', 'Second deck opening summary'))

    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Reload decks' }))
    const select = screen.getByLabelText('Scenario Deck')
    await waitFor(() => { expect(screen.getByRole('option', { name: 'Second Synthetic Deck' })).toBeInTheDocument() })
    await user.selectOptions(select, 'second-deck')
    expect(await screen.findByRole('heading', { level: 2, name: 'Second deck opening summary' })).toBeInTheDocument()
  })

  it('reloads edited card files from disk on demand', async () => {
    const { api } = await mountView()
    const reload = vi.spyOn(api, 'reloadDecks')
    const user = userEvent.setup()

    expect(await screen.findByRole('heading', {
      level: 2,
      name: 'Opening summary on bus fleet turnaround bottlenecks',
    })).toBeInTheDocument()
    const scenarioFile = join(workspace?.root ?? '', 'decks/sample-deck/scenarios/sc-01-opening-summary.yaml')
    await writeFile(scenarioFile, (await readFile(scenarioFile, 'utf8'))
      .replace('Opening summary on bus fleet turnaround bottlenecks', 'Reloaded opening summary'))
    await user.click(screen.getByRole('button', { name: 'Reload decks' }))

    expect(await screen.findByRole('button', { name: /Reloaded opening summary/ })).toBeInTheDocument()
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('surfaces per-card warnings without hiding valid scenarios', async () => {
    workspace = await createWorkspace()
    const scenarioDir = join(workspace.root, 'decks/sample-deck/scenarios')
    await writeFile(join(scenarioDir, 'sc-broken.yaml'), 'id: [unclosed\n')
    const api = fileBackedApi(workspace.root, workspace.decksRoot)
    render(<ScenarioDrillView sessionId="test-session" api={api} t={enT} />)
    const user = userEvent.setup()

    const toggle = await screen.findByRole('button', { name: 'Warnings (1)' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await user.click(toggle)

    expect(screen.getByRole('list', { name: 'Deck load warnings' })).toBeInTheDocument()
    expect(screen.getByText('sample-deck/scenarios/sc-broken.yaml')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Opening summary on bus fleet turnaround bottlenecks/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Challenging an overstated fast-charging/ })).toBeInTheDocument()
  })

  it('omits A4 badges when the deck has no manifest', async () => {
    workspace = await createWorkspace()
    await rm(join(workspace.root, 'decks/sample-deck/a4-sheet.yaml'))
    const api = fileBackedApi(workspace.root, workspace.decksRoot)
    render(<ScenarioDrillView sessionId="test-session" api={api} t={enT} />)

    expect(await screen.findByRole('heading', {
      level: 2,
      name: 'Opening summary on bus fleet turnaround bottlenecks',
    })).toBeInTheDocument()
    vi.useFakeTimers()
    fireEvent.click(screen.getByTestId('gd-primary'))
    fireEvent.click(screen.getByRole('button', { name: 'Skip reveal' }))
    fireEvent.click(screen.getByRole('button', { name: 'Speaking Cards (2)' }))
    expect(screen.getByText('open_summary')).toBeInTheDocument()
    expect(screen.queryAllByText('On A4 sheet')).toHaveLength(0)
  })

  it('switches labels with the active locale dictionary', async () => {
    workspace = await createWorkspace()
    const api = fileBackedApi(workspace.root, workspace.decksRoot)
    const view = render(<ScenarioDrillView sessionId="test-session" api={api} t={enT} />)
    expect(screen.getByRole('button', { name: 'Scenario Drill' })).toBeInTheDocument()

    view.rerender(<ScenarioDrillView sessionId="test-session" api={api} t={zhT} />)
    expect(screen.getByRole('button', { name: '情景演练' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重新加载情景库' })).toBeInTheDocument()
    expect(await screen.findByRole('heading', { level: 3, name: 'Stage 1: Critical Text Evaluation' })).toBeInTheDocument()
  })

  it('shows the empty state when no decks are configured', async () => {
    const api = fileBackedApi('/nonexistent-workspace', 'decks')
    render(<ScenarioDrillView sessionId="test-session" api={api} t={enT} />)
    expect((await screen.findAllByText('No scenario decks found')).length).toBeGreaterThan(0)
    expect(screen.getByText(/Add a deck under the configured decks root/)).toBeInTheDocument()
  })

  it('reports a load failure and recovers through the retry action', async () => {
    const failing: GdPracticeApi = {
      getPreferences: () => Promise.resolve({ defaultWpm: 150 }),
      listDecks: () => Promise.reject(new Error('network down')),
      reloadDecks: () => Promise.resolve({ decks: [], warnings: [] }),
      getDeckOverview: () => Promise.reject(new Error('unused')),
      getScenarioDetail: () => Promise.reject(new Error('unused')),
      getSourceExcerpt: () => Promise.reject(new Error('unused')),
      listAttempts: () => Promise.resolve({ attempts: [] }),
      submitDrillAttempt: () => Promise.reject(new Error('unused')),
      retryDrillAttempt: () => Promise.reject(new Error('unused')),
      releaseAttemptHandle: () => Promise.resolve(false),
      deleteDrillAttempt: () => Promise.reject(new Error('unused')),
      getAttemptDetail: () => Promise.reject(new Error('unused')),
      sendFollowUp: async function* () {},
      updateAttemptNote: () => Promise.reject(new Error('unused')),
      followAttemptStream: async function* () {},
      followStore: async function* () {},
    }
    render(<ScenarioDrillView sessionId="test-session" api={failing} t={enT} />)

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load scenario decks')
    expect(screen.getByText('network down')).toBeInTheDocument()

    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    expect((await screen.findAllByText('No scenario decks found')).length).toBeGreaterThan(0)
  })
})
