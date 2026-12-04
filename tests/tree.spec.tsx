// @vitest-environment jsdom
/**
 * Client seam: the left Scenario Tree as a readiness dashboard. Attempts arrive
 * through the same Host seam the browser uses: a bounded list plus the live
 * `followStore` feed shared by every mounted view.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { join } from 'node:path'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DrillAttempt } from '../src/attempt/model'
import { ScenarioDrillView } from '../src/client/ScenarioDrillView'
import { en, NS, type ViewKey } from '../src/client/locale'
import { fileBackedApi, type FileBackedApi } from './helpers/fixture'
import { createWorkspace, type TestWorkspace } from './helpers/workspace'

const enT: PropsLocale<typeof NS>['t'] = (key, params) => (en[key as ViewKey] ?? key)
  .replace(/\{(\w+)\}/g, (_match, name: string) => String(params?.[name] ?? ''))

const OPENING = 'sc-01-opening-summary'
const CHALLENGE = 'sc-02-challenge-assumption'

function completed(overrides: Partial<DrillAttempt> = {}): DrillAttempt {
  return {
    id: 'attempt-1',
    deckId: 'sample-deck',
    scenarioId: OPENING,
    parentSessionId: 'outer-session',
    scenarioSnapshot: {
      title: 'Opening summary on bus fleet turnaround bottlenecks',
      stage: 'stage1',
      latestTurnSpeaker: 'Host / Prompt',
      latestTurnText: 'Let us open Stage 1 with the main operational trade-off.',
      latestTurnRevealedText: 'Let us open Stage 1 with the main operational trade-off.',
      interruptedEarly: false,
    },
    status: 'completed',
    createdAt: '2026-01-02T03:04:05.000Z',
    lastActiveAt: '2026-01-02T03:04:05.000Z',
    waitTimeMs: 1000,
    speakingTimeMs: 40_000,
    inputMode: 'text',
    editedTranscript: 'Actually, the trade-off is grid load.',
    sessionId: 'session-1',
    followUpCount: 0,
    evaluation: {
      overallSummary: 'Names the trade-off.',
      dimensions: [
        { key: 'content', label: 'Content', score: 7, comment: '' },
        { key: 'language', label: 'Language', score: 5, comment: '' },
      ],
      rawMarkdown: '## Overall',
    },
    ...overrides,
  }
}

describe('Scenario Tree readiness dashboard', () => {
  let workspace: TestWorkspace | undefined

  afterEach(async () => {
    cleanup()
    vi.useRealTimers()
    await workspace?.cleanup()
    workspace = undefined
  })

  async function mountTree(options: {
    views?: number
    onOpenAttempt?: (attemptId: string | undefined) => void
    prepare?: (created: TestWorkspace) => Promise<void>
  } = {}): Promise<{ api: FileBackedApi; opened: string[] }> {
    workspace = await createWorkspace()
    await options.prepare?.(workspace)
    const api = fileBackedApi(workspace.root, workspace.decksRoot)
    const opened: string[] = []
    for (let index = 0; index < (options.views ?? 1); index += 1) {
      render(
        <ScenarioDrillView
          sessionId={`session-${index}`}
          api={api}
          t={enT}
          onOpenAttempt={options.onOpenAttempt ?? ((attemptId) => { if (attemptId !== undefined) opened.push(attemptId) })}
        />,
      )
    }
    await screen.findAllByRole('heading', {
      level: 2,
      name: 'Opening summary on bus fleet turnaround bottlenecks',
    })
    return { api, opened }
  }

  /** Store one attempt as a completing tab would and let the feed land. */
  async function record(api: FileBackedApi, attempt: DrillAttempt): Promise<void> {
    await act(async () => {
      api.putAttempt(attempt)
      await Promise.resolve()
    })
  }

  function overview(): HTMLElement {
    return screen.getByTestId('gd-overview')
  }

  it('derives the overview strip and scales each score icon against the deck rubric', async () => {
    const { api } = await mountTree()

    expect(overview()).toHaveTextContent('Practiced 0/2')
    expect(screen.getByTestId('gd-metric-wait')).toHaveTextContent('Avg wait —')
    expect(screen.getByTestId('gd-metric-score')).toHaveTextContent('Recent score —')
    for (const pie of screen.getAllByTestId('gd-score-pie')) {
      expect(pie).toHaveAttribute('data-practiced', 'false')
      expect(pie).toHaveAttribute('width', '16')
      expect(pie).toHaveAttribute('height', '16')
    }

    await record(api, completed())

    await waitFor(() => { expect(overview()).toHaveTextContent('Practiced 1/2') })
    expect(screen.getByTestId('gd-metric-wait')).toHaveTextContent('Avg wait 1.0s')
    expect(screen.getByTestId('gd-metric-wait')).toHaveAttribute('data-tone', 'green')
    expect(screen.getByTestId('gd-metric-score')).toHaveTextContent('Recent score 12.0/15')

    const pie = screen.getByRole('img', { name: 'Score 12 of 15' })
    expect(pie).toHaveAttribute('data-tone', 'green')
    expect(pie).toHaveAttribute('data-practiced', 'true')
    expect(pie).toHaveAttribute('width', '16')
  })

  it('reads the rubric ceiling from the deck instead of a hardcoded total', async () => {
    const { api } = await mountTree({
      prepare: async (created) => {
        const file = join(created.root, 'decks/sample-deck/deck.yaml')
        await writeFile(file, (await readFile(file, 'utf8')).replace('maxTotalScore: 15', 'maxTotalScore: 20'))
      },
    })

    await record(api, completed())

    await waitFor(() => { expect(screen.getByRole('img', { name: 'Score 12 of 20' })).toBeInTheDocument() })
    expect(screen.getByTestId('gd-metric-score')).toHaveTextContent('Recent score 12.0/20')
    // 12/20 is exactly 60% of the rubric: amber, not green.
    expect(screen.getByRole('img', { name: 'Score 12 of 20' })).toHaveAttribute('data-tone', 'amber')
  })

  /** One stage whose two cards disagree between deck order and likelihood. */
  async function mergeStage(created: TestWorkspace): Promise<void> {
    const directory = join(created.root, 'decks/sample-deck/scenarios')
    const first = join(directory, 'sc-01-opening-summary.yaml')
    const second = join(directory, 'sc-02-challenge-assumption.yaml')
    await writeFile(first, (await readFile(first, 'utf8')).replace('likelihood: 5', 'likelihood: 3'))
    await writeFile(second, (await readFile(second, 'utf8'))
      .replace('stage: stage2', 'stage: stage1')
      .replace('likelihood: 4', 'likelihood: 4'))
  }

  function cardOrder(): string[] {
    return screen.queryAllByTestId('gd-tree-row').map(row => row.getAttribute('data-scenario-id') ?? '')
  }

  function drill(): HTMLElement {
    return screen.getByTestId('gd-drill')
  }

  it('orders one stage by all four sort modes', async () => {
    const { api } = await mountTree({ prepare: mergeStage })
    await record(api, completed({
      id: 'older',
      scenarioId: OPENING,
      waitTimeMs: 2400,
      createdAt: '2026-01-02T03:04:05.000Z',
      evaluation: {
        overallSummary: '',
        dimensions: [{ key: 'content', label: 'Content', score: 4, comment: '' }],
        rawMarkdown: '',
      },
    }))
    await record(api, completed({
      id: 'newer',
      scenarioId: CHALLENGE,
      waitTimeMs: 1000,
      createdAt: '2026-01-03T03:04:05.000Z',
      evaluation: {
        overallSummary: '',
        dimensions: [{ key: 'content', label: 'Content', score: 12, comment: '' }],
        rawMarkdown: '',
      },
    }))

    const sort = screen.getByLabelText('Sort')
    expect(cardOrder()).toEqual([CHALLENGE, OPENING])

    fireEvent.change(sort, { target: { value: 'order' } })
    expect(cardOrder()).toEqual([OPENING, CHALLENGE])

    fireEvent.change(sort, { target: { value: 'weakest' } })
    expect(cardOrder()).toEqual([OPENING, CHALLENGE])

    fireEvent.change(sort, { target: { value: 'recent' } })
    expect(cardOrder()).toEqual([CHALLENGE, OPENING])
  })

  it('keeps the card being viewed while hiding practiced cards, then walks only visible rows', async () => {
    const { api } = await mountTree()
    await record(api, completed())
    expect(cardOrder()).toEqual([OPENING, CHALLENGE])

    fireEvent.click(screen.getByLabelText('Hide practiced cards'))
    // The just-finished card is still open on the right, so it stays visible.
    expect(cardOrder()).toEqual([OPENING, CHALLENGE])

    fireEvent.keyDown(drill(), { key: 'ArrowRight' })
    await waitFor(() => {
      expect(screen.getByRole('heading', {
        level: 2,
        name: 'Challenging an overstated fast-charging efficiency claim',
      })).toBeInTheDocument()
    })
    expect(cardOrder()).toEqual([CHALLENGE])

    // Nothing else is visible backwards, so the tree does not move.
    fireEvent.keyDown(drill(), { key: 'ArrowLeft' })
    expect(screen.getByRole('heading', {
      level: 2,
      name: 'Challenging an overstated fast-charging efficiency claim',
    })).toBeInTheDocument()

    fireEvent.click(screen.getByLabelText('Hide practiced cards'))
    expect(cardOrder()).toEqual([OPENING, CHALLENGE])
  })

  it('walks arrow keys in the displayed order, not the deck order', async () => {
    const { api } = await mountTree({ prepare: mergeStage })
    await record(api, completed({ scenarioId: OPENING }))
    await record(api, completed({ id: 'attempt-2', scenarioId: CHALLENGE }))

    fireEvent.change(screen.getByLabelText('Sort'), { target: { value: 'likelihood' } })
    expect(cardOrder()).toEqual([CHALLENGE, OPENING])
    // The opening card is still selected, so "previous" in this order is the challenge.
    fireEvent.keyDown(drill(), { key: 'ArrowLeft' })
    await waitFor(() => {
      expect(screen.getByRole('heading', {
        level: 2,
        name: 'Challenging an overstated fast-charging efficiency claim',
      })).toBeInTheDocument()
    })

    fireEvent.change(screen.getByLabelText('Sort'), { target: { value: 'order' } })
    expect(cardOrder()).toEqual([OPENING, CHALLENGE])
    fireEvent.keyDown(drill(), { key: 'ArrowLeft' })
    await waitFor(() => {
      expect(screen.getByRole('heading', {
        level: 2,
        name: 'Opening summary on bus fleet turnaround bottlenecks',
      })).toBeInTheDocument()
    })
  })

  it('expands the active card into reverse-chronological attempt rows', async () => {
    const { api, opened } = await mountTree()
    await record(api, completed({ id: 'older', createdAt: '2026-01-02T03:04:05.000Z', waitTimeMs: 2400 }))
    await record(api, completed({ id: 'newer', createdAt: '2026-01-03T04:05:06.000Z', waitTimeMs: 900 }))

    // The open card starts expanded; its history is newest first.
    const rows = await screen.findAllByTestId('gd-attempt-row')
    expect(rows.map(row => row.getAttribute('data-attempt-id'))).toEqual(['newer', 'older'])
    expect(rows[0]).toHaveTextContent('2026-01-03 04:05')
    expect(rows[0]).toHaveTextContent('0.9s')
    expect(rows[0]).toHaveTextContent('00:40.0')
    expect(rows[0]).toHaveTextContent('Completed')
    expect(rows[0]).toHaveTextContent('12/15')

    // Opening a row hands its id to the pane that owns replay.
    fireEvent.click(within(rows[0] as HTMLElement).getByRole('button', { name: /2026-01-03 04:05/ }))
    expect(opened).toEqual(['newer'])

    fireEvent.click(screen.getByRole('button', { name: 'Hide attempts' }))
    expect(screen.queryAllByTestId('gd-attempt-row')).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: 'Show attempts' }))
    expect(screen.getAllByTestId('gd-attempt-row')).toHaveLength(2)
  })

  it('leaves another card history collapsed until asked', async () => {
    const { api } = await mountTree()
    await record(api, completed({ id: 'challenge', scenarioId: CHALLENGE }))

    expect(screen.queryAllByTestId('gd-attempt-row')).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: 'Show attempts' }))
    expect(screen.getAllByTestId('gd-attempt-row').map(row => row.getAttribute('data-attempt-id')))
      .toEqual(['challenge'])
  })

  it('confirms a deletion in an accessible modal and removes only that attempt', async () => {
    const { api } = await mountTree()
    await record(api, completed({ id: 'keep', createdAt: '2026-01-02T03:04:05.000Z' }))
    await record(api, completed({ id: 'drop', createdAt: '2026-01-03T03:04:05.000Z' }))
    const remove = vi.spyOn(api, 'deleteDrillAttempt')
    const dropper = screen.getAllByRole('button', { name: 'Delete attempt' })[0] as HTMLElement
    act(() => { dropper.focus() })
    fireEvent.click(dropper)

    const dialog = screen.getByRole('dialog', { name: 'Delete this attempt?' })
    expect(dialog).toHaveAttribute('aria-modal', 'true')
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus()
    expect(within(dialog).getByText(/DSH Session log stays intact/)).toBeInTheDocument()

    // Escape is the safe way out and restores focus to the row that opened it.
    fireEvent.keyDown(dialog, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(dropper).toHaveFocus()
    expect(remove).not.toHaveBeenCalled()
    expect(screen.getAllByTestId('gd-attempt-row')).toHaveLength(2)

    fireEvent.click(screen.getAllByRole('button', { name: 'Delete attempt' })[0] as HTMLElement)
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }))

    await waitFor(() => { expect(remove).toHaveBeenCalledWith('drop') })
    await waitFor(() => {
      expect(screen.getAllByTestId('gd-attempt-row').map(row => row.getAttribute('data-attempt-id')))
        .toEqual(['keep'])
    })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('hands a clicked attempt to the playback pane that owns replay', async () => {
    const { api } = await mountTree()
    await record(api, completed())

    fireEvent.click(await screen.findByRole('button', { name: /2026-01-02 03:04/ }))

    // Replay itself belongs to the pane; the tree only forwards the id.
    expect(await screen.findByTestId('gd-playback')).toBeInTheDocument()
    expect(screen.queryByTestId('gd-drill')).not.toBeInTheDocument()
    expect(await screen.findByTestId('gd-playback-transcript'))
      .toHaveTextContent('Actually, the trade-off is grid load.')
  })

  it('closes the playback pane when that attempt is deleted', async () => {
    const { api } = await mountTree()
    await record(api, completed())

    fireEvent.click(await screen.findByRole('button', { name: /2026-01-02 03:04/ }))
    expect(await screen.findByTestId('gd-playback')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Delete attempt' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }))

    await waitFor(() => { expect(screen.queryByTestId('gd-playback')).not.toBeInTheDocument() })
    await waitFor(() => { expect(screen.queryAllByTestId('gd-attempt-row')).toHaveLength(0) })
  })

  it('groups attempts whose scenario file is gone under Archived Scenarios', async () => {
    const { api, opened } = await mountTree()
    await record(api, completed({
      id: 'orphan',
      scenarioId: 'sc-99-removed',
      scenarioSnapshot: {
        title: 'Retired scenario',
        stage: 'stage1',
        latestTurnSpeaker: 'Host',
        latestTurnText: 'Turn.',
        latestTurnRevealedText: 'Turn.',
        interruptedEarly: false,
      },
    }))

    // An archived attempt is history, not a practiced card.
    expect(screen.getByTestId('gd-overview')).toHaveTextContent('Practiced 0/2')
    expect(cardOrder()).toEqual([OPENING, CHALLENGE])
    expect(screen.queryAllByTestId('gd-attempt-row')).toHaveLength(0)

    fireEvent.click(screen.getByRole('button', { name: 'Archived Scenarios (1)' }))
    const rows = screen.getAllByTestId('gd-attempt-row')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toHaveTextContent('Retired scenario')
    fireEvent.click(within(rows[0] as HTMLElement).getByRole('button', { name: /Retired scenario/ }))
    expect(opened).toEqual(['orphan'])
  })

  it('re-reads the decks when another tab reloads them from disk', async () => {
    const { api } = await mountTree({ views: 2 })
    const scenarioFile = join(workspace?.root ?? '', 'decks/sample-deck/scenarios/sc-01-opening-summary.yaml')
    await writeFile(scenarioFile, (await readFile(scenarioFile, 'utf8'))
      .replace('Opening summary on bus fleet turnaround bottlenecks', 'Reloaded opening summary'))

    // Tab 1 pressing "Reload decks" is one shared Host call for every tab.
    await act(async () => {
      await api.reloadDecks()
    })

    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: /Reloaded opening summary/ })).toHaveLength(2)
    })
  })

  it('drops this tab selection when another tab reloaded the deck away', async () => {
    await mountTree({ views: 2 })
    await rm(join(workspace?.root ?? '', 'decks/sample-deck'), { recursive: true, force: true })

    // Tab 1 pressing "Reload decks" is one shared Host call for every tab.
    await act(async () => {
      await screen.getAllByRole('button', { name: 'Reload decks' })[0]?.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      )
    })

    await waitFor(() => {
      expect(screen.queryAllByTestId('gd-tree-row')).toHaveLength(0)
    })
    expect(screen.getAllByText('No scenario decks found').length).toBeGreaterThanOrEqual(2)
  })

  it('keeps two mounted views in step without sharing their drill timers', async () => {
    const { api } = await mountTree({ views: 2 })
    expect(screen.getAllByTestId('gd-drill')).toHaveLength(2)

    // A finished attempt recorded by one tab shows up in both trees.
    await act(async () => {
      api.putAttempt(completed())
      await Promise.resolve()
    })
    for (const strip of screen.getAllByTestId('gd-overview')) {
      expect(strip).toHaveTextContent('Practiced 1/2')
    }

    // Deleting from tab 1 removes the row from tab 2 as well.
    fireEvent.click(screen.getAllByRole('button', { name: 'Delete attempt' })[0] as HTMLElement)
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }))
    await waitFor(() => { expect(screen.queryAllByTestId('gd-attempt-row')).toHaveLength(0) })
    for (const strip of screen.getAllByTestId('gd-overview')) {
      expect(strip).toHaveTextContent('Practiced 0/2')
    }

    // Each tab keeps its own drill state: tab 1 starts its dialogue, tab 2 stays
    // on comprehension with an untouched timer.
    vi.useFakeTimers()
    const drills = screen.getAllByTestId('gd-drill')
    fireEvent.keyDown(drills[0] as HTMLElement, { key: ' ' })
    fireEvent.click(screen.getAllByRole('button', { name: 'Skip reveal' })[0] as HTMLElement)
    act(() => { vi.advanceTimersByTime(1200) })
    expect(screen.getAllByTestId('gd-timer')[0]).toHaveTextContent('1.2s')
    expect(screen.getAllByTestId('gd-drill')[1]).toHaveAttribute('data-phase', 'comprehending')
    expect(screen.getAllByTestId('gd-timer')[1]).toHaveTextContent('0.0s')
  })

  it('keeps a history longer than the Agent page bound complete in the tree', async () => {
    const { api } = await mountTree()
    // 22 rows on the open card and 3 on a removed card: only the 20 newest rows
    // carry a 1.0s wait, so a truncated history would show 1.5s instead of 1.4s.
    for (let index = 0; index < 25; index += 1) {
      await record(api, completed({
        id: `attempt-${index}`,
        scenarioId: index < 3 ? 'sc-99-removed' : OPENING,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
        waitTimeMs: index < 20 ? 1000 : 3000,
      }))
    }

    expect(overview()).toHaveTextContent('Practiced 1/2')
    expect(screen.getByTestId('gd-metric-wait')).toHaveTextContent('Avg wait 1.4s')
    expect(screen.getByRole('button', { name: /Opening summary/ })).toHaveTextContent('22 attempts')
    expect(screen.getAllByTestId('gd-attempt-row')).toHaveLength(22)

    fireEvent.click(screen.getByRole('button', { name: 'Archived Scenarios (3)' }))
    const archived = screen.getAllByTestId('gd-attempt-row').slice(22)
    expect(archived).toHaveLength(3)
  })

  it('counts a completed attempt without scored dimensions as practiced', async () => {
    const { api } = await mountTree()
    await record(api, completed({
      evaluation: { overallSummary: 'Reviewed.', dimensions: [], rawMarkdown: '## Overall' },
    }))

    await waitFor(() => { expect(overview()).toHaveTextContent('Practiced 1/2') })
    const pie = screen.getByRole('img', { name: 'Reviewed, no score' })
    expect(pie).toHaveAttribute('data-practiced', 'true')
    expect(pie).not.toHaveAttribute('data-tone')
    expect(screen.getByTestId('gd-metric-score')).toHaveTextContent('Recent score —')
    expect(screen.getByRole('button', { name: /Opening summary/ })).toHaveTextContent('1 attempt')
  })

  it('shows each card attempt count, latest wait, and latest score', async () => {
    const { api } = await mountTree()
    await record(api, completed({
      waitTimeMs: 2400,
      evaluation: {
        overallSummary: '',
        dimensions: [{ key: 'content', label: 'Content', score: 4, comment: '' }],
        rawMarkdown: '',
      },
    }))

    const row = await screen.findByRole('button', { name: /Opening summary on bus fleet turnaround bottlenecks/ })
    expect(row).toHaveTextContent('1 attempt')
    expect(row).toHaveTextContent('wait 2.4s')
    expect(row).toHaveTextContent('score 4/15')
    expect(screen.getByRole('button', { name: /Challenging an overstated fast-charging/ }))
      .not.toHaveTextContent('wait')
  })
})
