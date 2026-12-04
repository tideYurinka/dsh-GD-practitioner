// @vitest-environment jsdom
/**
 * Client seam: the keyboard drill loop of `<ScenarioDrillView />` driven by the
 * real synthetic deck through the Host projections, with fake timers.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ScenarioDrillView } from '../src/client/ScenarioDrillView'
import type { DrillSubmission } from '../src/client/drill'
import type { GdPracticeApi } from '../src/client/api'
import { writeRevealWpm } from '../src/client/preferences'
import { en, NS, type ViewKey } from '../src/client/locale'
import type { DrillPreferences } from '../src/settings'
import { fileBackedApi } from './helpers/fixture'
import { createWorkspace, type TestWorkspace } from './helpers/workspace'

const OPENING_TURN = /Let us open Stage 1/

const enT: PropsLocale<typeof NS>['t'] = (key, params) => (en[key as ViewKey] ?? key)
  .replace(/\{(\w+)\}/g, (_match, name: string) => String(params?.[name] ?? ''))

function drill(): HTMLElement {
  return screen.getByTestId('gd-drill')
}

function timer(): HTMLElement {
  return screen.getByTestId('gd-timer')
}

function latestText(): string {
  return screen.getByTestId('gd-latest-text').textContent ?? ''
}

function pressSpace(): boolean {
  return fireEvent.keyDown(drill(), { key: ' ' })
}

function advance(ms: number): void {
  act(() => { vi.advanceTimersByTime(ms) })
}

function reachWaiting(): void {
  pressSpace()
  fireEvent.click(screen.getByRole('button', { name: 'Skip reveal' }))
}

interface MountOptions {
  onSubmitAttempt?: (submission: DrillSubmission) => void
  fakeTimers?: boolean
  preferences?: DrillPreferences
  prepare?: (workspace: TestWorkspace) => Promise<void>
}

describe('Scenario Drill keyboard loop', () => {
  let workspace: TestWorkspace | undefined

  afterEach(async () => {
    cleanup()
    vi.useRealTimers()
    window.localStorage.clear()
    await workspace?.cleanup()
    workspace = undefined
  })

  async function mountDrill(options: MountOptions = {}): Promise<GdPracticeApi> {
    workspace = await createWorkspace()
    await options.prepare?.(workspace)
    const api = fileBackedApi(workspace.root, workspace.decksRoot, options.preferences)
    render(<ScenarioDrillView sessionId="test-session" api={api} t={enT} onSubmitAttempt={options.onSubmitAttempt} />)
    await screen.findByRole('heading', {
      level: 2,
      name: 'Opening summary on bus fleet turnaround bottlenecks',
    })
    if (options.fakeTimers !== false) vi.useFakeTimers()
    return api
  }

  it('hides the unrevealed turn and cards while comprehending, then streams the turn into a timed wait', async () => {
    await mountDrill()

    expect(screen.getByText(/Stage 1 has just begun/)).toBeInTheDocument()
    expect(screen.queryByText(OPENING_TURN)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Speaking Cards/ })).not.toBeInTheDocument()
    expect(screen.getByTestId('gd-primary')).toHaveTextContent('Reading done')

    pressSpace()
    expect(screen.getByTestId('gd-primary')).toHaveTextContent('Jump in early')
    expect(latestText()).toBe('Let')
    expect(screen.getByRole('button', { name: 'Skip reveal' })).toBeInTheDocument()

    advance(399)
    expect(latestText()).toBe('Let')
    advance(1)
    expect(latestText()).toBe('Let us')

    fireEvent.click(screen.getByRole('button', { name: 'Skip reveal' }))
    expect(latestText()).toContain('which metric should anchor our comparison')
    expect(screen.queryByRole('button', { name: 'Skip reveal' })).not.toBeInTheDocument()
    expect(screen.getByTestId('gd-primary')).toHaveTextContent('Start speaking')

    advance(1000)
    expect(timer()).toHaveTextContent('1.0s')
    expect(timer()).toHaveAttribute('data-tone', 'green')
    advance(1000)
    expect(timer()).toHaveTextContent('2.0s')
    expect(timer()).toHaveAttribute('data-tone', 'green')
    advance(2000)
    expect(timer()).toHaveTextContent('4.0s')
    expect(timer()).toHaveAttribute('data-tone', 'amber')
    advance(100)
    expect(timer()).toHaveTextContent('4.1s')
    expect(timer()).toHaveAttribute('data-tone', 'red')
  })

  it('pauses longer after punctuation at the persisted reveal pace', async () => {
    await mountDrill({
      prepare: async (created) => {
        const file = join(created.root, 'decks/sample-deck/scenarios/sc-01-opening-summary.yaml')
        const yaml = await readFile(file, 'utf8')
        await writeFile(file, yaml.replace(/text: "Let us open[^"]*"/, 'text: "First, second third."'))
      },
    })

    fireEvent.change(screen.getByLabelText('Reveal pace'), { target: { value: '120' } })
    pressSpace()
    expect(latestText()).toBe('First,')

    advance(749)
    expect(latestText()).toBe('First,')
    advance(1)
    expect(latestText()).toBe('First, second')
    advance(499)
    expect(latestText()).toBe('First, second')
    advance(1)
    expect(latestText()).toBe('First, second third.')
    expect(screen.getByTestId('gd-primary')).toHaveTextContent('Start speaking')
  })

  it('ignores early interruption inside the 300ms debounce and freezes the revealed prefix afterwards', async () => {
    await mountDrill()

    pressSpace()
    advance(100)
    pressSpace()
    expect(screen.getByTestId('gd-primary')).toHaveTextContent('Jump in early')
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()

    advance(250)
    pressSpace()
    expect(screen.getByRole('textbox')).toBeInTheDocument()
    expect(latestText()).toBe('Let')
    expect(screen.getByText('Interrupted early')).toBeInTheDocument()
    expect(timer()).toHaveTextContent('00:00.0')
    expect(screen.getByTestId('gd-frozen-wait')).toHaveTextContent('Wait 0.0s')

    advance(5000)
    expect(latestText()).toBe('Let')
    expect(timer()).toHaveTextContent('00:05.0')
  })

  it('times the speaking phase, auto-stops at 120s, and reports the submission once', async () => {
    const onSubmitAttempt = vi.fn()
    await mountDrill({ onSubmitAttempt })

    pressSpace()
    fireEvent.click(screen.getByRole('button', { name: 'Skip reveal' }))
    advance(1200)
    pressSpace()

    expect(screen.getByTestId('gd-frozen-wait')).toHaveTextContent('Wait 1.2s')
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'A spoken answer.' } })

    advance(30000)
    expect(timer()).toHaveTextContent('00:30.0')
    expect(timer()).toHaveAttribute('data-tone', 'green')
    advance(30000)
    expect(timer()).toHaveTextContent('01:00.0')
    expect(timer()).toHaveAttribute('data-tone', 'green')
    advance(30000)
    expect(timer()).toHaveTextContent('01:30.0')
    expect(timer()).toHaveAttribute('data-tone', 'amber')
    advance(5000)
    expect(timer()).toHaveTextContent('01:35.0')
    expect(timer()).toHaveAttribute('data-tone', 'red')
    expect(onSubmitAttempt).not.toHaveBeenCalled()

    advance(25000)
    expect(onSubmitAttempt).toHaveBeenCalledTimes(1)
    expect(onSubmitAttempt).toHaveBeenCalledWith(expect.objectContaining({
      deckId: 'sample-deck',
      scenarioId: 'sc-01-opening-summary',
      inputMode: 'text',
      waitTimeMs: 1200,
      speakingTimeMs: 120000,
      interruptedEarly: false,
      editedTranscript: 'A spoken answer.',
    }))
    expect(onSubmitAttempt.mock.calls[0]?.[0].latestTurnRevealedText)
      .toContain('which metric should anchor our comparison')
    expect(screen.getByTestId('gd-frozen-wait')).toHaveTextContent('Wait 1.2s')
    expect(screen.getByTestId('gd-primary')).toHaveTextContent('Submitted')

    advance(10000)
    expect(timer()).toHaveTextContent('02:00.0')
    expect(onSubmitAttempt).toHaveBeenCalledTimes(1)
  })

  it('caps the speaking timer at 120s without recording an empty response', async () => {
    const onSubmitAttempt = vi.fn()
    await mountDrill({ onSubmitAttempt })
    reachWaiting()
    pressSpace()

    advance(120000)
    expect(timer()).toHaveTextContent('02:00.0')
    expect(screen.getByRole('textbox')).toBeInTheDocument()
    expect(onSubmitAttempt).not.toHaveBeenCalled()

    const box = screen.getByRole('textbox')
    fireEvent.change(box, { target: { value: 'Late answer.' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(onSubmitAttempt).toHaveBeenCalledWith(expect.objectContaining({
      speakingTimeMs: 120000,
      editedTranscript: 'Late answer.',
    }))
  })

  it('submits the typed response with Enter while keeping Shift+Enter and Esc in the box', async () => {
    const onSubmitAttempt = vi.fn()
    await mountDrill({ onSubmitAttempt })

    advance(7000)
    pressSpace()
    fireEvent.click(screen.getByRole('button', { name: 'Skip reveal' }))
    advance(800)
    pressSpace()

    const box = screen.getByRole('textbox')
    expect(document.activeElement).toBe(box)

    fireEvent.keyDown(box, { key: 'Enter', isComposing: true })
    expect(fireEvent.keyDown(box, { key: 'Enter', shiftKey: true })).toBe(true)
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(onSubmitAttempt).not.toHaveBeenCalled()

    fireEvent.change(box, { target: { value: 'First line' } })
    fireEvent.keyDown(box, { key: 'Escape' })
    expect(document.activeElement).toBe(drill())

    act(() => { box.focus() })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(onSubmitAttempt).toHaveBeenCalledTimes(1)
    expect(onSubmitAttempt).toHaveBeenCalledWith(expect.objectContaining({
      editedTranscript: 'First line',
      waitTimeMs: 800,
      speakingTimeMs: 0,
      interruptedEarly: false,
    }))
    expect(onSubmitAttempt.mock.calls[0]?.[0].comprehensionTimeMs).toBeGreaterThanOrEqual(7000)
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(screen.getByText('First line')).toBeInTheDocument()

    advance(5000)
    expect(timer()).toHaveTextContent('00:00.0')
  })

  it('honors the IME, modifier, editable, modal, and repeat shortcut guards', async () => {
    await mountDrill()
    const primary = screen.getByTestId('gd-primary')

    expect(fireEvent.keyDown(drill(), { key: ' ', isComposing: true })).toBe(true)
    expect(fireEvent.keyDown(drill(), { key: ' ', keyCode: 229 })).toBe(true)
    expect(fireEvent.keyDown(drill(), { key: ' ', ctrlKey: true })).toBe(true)
    expect(fireEvent.keyDown(drill(), { key: ' ', altKey: true })).toBe(true)
    expect(fireEvent.keyDown(drill(), { key: ' ', metaKey: true })).toBe(true)
    expect(fireEvent.keyDown(drill(), { key: ' ', repeat: true })).toBe(true)
    expect(primary).toHaveTextContent('Reading done')
    expect(primary).toBe(screen.getByTestId('gd-primary'))

    const modal = document.createElement('div')
    modal.setAttribute('role', 'dialog')
    modal.setAttribute('aria-modal', 'true')
    document.body.appendChild(modal)
    expect(fireEvent.keyDown(drill(), { key: ' ' })).toBe(true)
    expect(primary).toHaveTextContent('Reading done')
    modal.remove()

    expect(fireEvent.keyDown(drill(), { key: ' ' })).toBe(false)
    expect(primary).toHaveTextContent('Jump in early')
    expect(screen.getByTestId('gd-primary')).toBe(primary)

    fireEvent.click(screen.getByRole('button', { name: 'Skip reveal' }))
    pressSpace()
    const box = screen.getByRole('textbox')
    expect(fireEvent.keyDown(box, { key: ' ' })).toBe(true)
    expect(screen.getByRole('textbox')).toBe(box)
  })

  it('leaves Space to focused card controls while arrows still navigate', async () => {
    await mountDrill({ fakeTimers: false })
    reachWaiting()
    fireEvent.click(screen.getByRole('button', { name: 'Speaking Cards (2)' }))
    const script = screen.getAllByRole('button', { name: 'Show practice script' })[0] as HTMLElement

    expect(fireEvent.keyDown(script, { key: ' ' })).toBe(true)
    expect(screen.getByTestId('gd-primary')).toHaveTextContent('Start speaking')

    fireEvent.keyDown(script, { key: 'ArrowRight' })
    expect(await screen.findByRole('heading', {
      level: 2,
      name: 'Challenging an overstated fast-charging efficiency claim',
    })).toBeInTheDocument()
  })

  it('navigates linearly with the arrow keys, blocks them while speaking, and remounts at the top', async () => {

    await mountDrill({ fakeTimers: false })
    const firstPane = screen.getByTestId('gd-scroll')
    firstPane.scrollTop = 500

    fireEvent.keyDown(drill(), { key: 'ArrowRight' })
    expect(await screen.findByRole('heading', {
      level: 2,
      name: 'Challenging an overstated fast-charging efficiency claim',
    })).toBeInTheDocument()
    expect(screen.queryByText(/Actually, Report B/)).not.toBeInTheDocument()
    const secondPane = screen.getByTestId('gd-scroll')
    expect(secondPane).not.toBe(firstPane)
    expect(secondPane.scrollTop).toBe(0)

    fireEvent.keyDown(drill(), { key: 'ArrowLeft' })
    expect(await screen.findByRole('heading', {
      level: 2,
      name: 'Opening summary on bus fleet turnaround bottlenecks',
    })).toBeInTheDocument()

    pressSpace()
    fireEvent.click(screen.getByRole('button', { name: 'Skip reveal' }))
    pressSpace()
    expect(screen.getByTestId('gd-next')).toBeDisabled()
    expect(screen.getByTestId('gd-previous')).toBeDisabled()
    fireEvent.keyDown(drill(), { key: 'ArrowRight' })
    expect(screen.getByRole('heading', {
      level: 2,
      name: 'Opening summary on bus fleet turnaround bottlenecks',
    })).toBeInTheDocument()
  })

  it('reveals Speaking Cards in two levels with source lookup and keeps timers running', async () => {
    await mountDrill()
    const primary = screen.getByTestId('gd-primary')
    reachWaiting()
    advance(1000)
    expect(timer()).toHaveTextContent('1.0s')

    const drawer = screen.getByRole('button', { name: 'Speaking Cards (2)' })
    expect(drawer).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('open_summary')).not.toBeInTheDocument()
    fireEvent.click(drawer)

    expect(screen.getByText('open_summary')).toBeInTheDocument()
    expect(screen.getByText('@ Stage 1 start -> [+] Frame core trade-off & invite peer metric')).toBeInTheDocument()
    expect(screen.getByText('[M] Core tension: bus turnaround speed vs depot grid upgrades')).toBeInTheDocument()
    expect(screen.getAllByText('On A4 sheet')).toHaveLength(1)
    expect(screen.queryByText(/To kick off Stage 1/)).not.toBeInTheDocument()
    expect(screen.queryByText(/Practice script/)).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '[A]' }))
    expect(screen.getByText(/Depot Study A on modular battery swapping/)).toBeInTheDocument()

    const scriptToggles = screen.getAllByRole('button', { name: 'Show practice script' })
    expect(scriptToggles).toHaveLength(2)
    fireEvent.click(scriptToggles[0] as HTMLElement)
    expect(screen.getByText(/To kick off Stage 1, the main reading centers on a clear operational trade-off/))
      .toBeInTheDocument()
    expect(screen.getAllByText(/Practice script/).some(element => element.textContent === 'Practice script · 38s'))
      .toBe(true)
    expect(screen.getByRole('button', { name: 'Hide practice script' })).toBeInTheDocument()

    advance(500)
    expect(timer()).toHaveTextContent('1.5s')
    expect(screen.getByTestId('gd-primary')).toBe(primary)
    expect(screen.getByTestId('gd-dock')).toContainElement(primary)
  })

  it('looks up external A4 legends and spoken citations on demand', async () => {
    await mountDrill({ fakeTimers: false })
    fireEvent.click(screen.getByRole('button', { name: /Challenging an overstated fast-charging/ }))
    await screen.findByRole('heading', {
      level: 2,
      name: 'Challenging an overstated fast-charging efficiency claim',
    })
    reachWaiting()
    fireEvent.click(screen.getByRole('button', { name: 'Speaking Cards (2)' }))

    expect(screen.getAllByText('On A4 sheet')).toHaveLength(2)
    expect(screen.queryByText(/2024 Fleet Benchmark/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '[1]' }))

    expect(screen.getByText(/2024 Fleet Benchmark: 8 min swap vs 42 min fast-charge turnaround/))
      .toBeInTheDocument()
    expect(screen.getByText(/the 2024 municipal fleet reliability benchmark/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '[1]' }))
    expect(screen.queryByText(/2024 Fleet Benchmark/)).not.toBeInTheDocument()
  })

  it('pauses auto-scroll on manual scroll and jumps back with the floating control', async () => {
    await mountDrill()

    pressSpace()
    const pane = screen.getByTestId('gd-scroll')
    Object.defineProperty(pane, 'scrollHeight', { configurable: true, value: 1200 })
    Object.defineProperty(pane, 'clientHeight', { configurable: true, value: 400 })
    expect(pane.scrollTop).toBe(0)

    advance(400)
    expect(pane.scrollTop).toBe(1200)

    pane.scrollTop = 200
    fireEvent.scroll(pane)
    expect(screen.getByTestId('gd-back-to-bottom')).toBeInTheDocument()

    advance(400)
    expect(pane.scrollTop).toBe(200)
    expect(screen.getByTestId('gd-back-to-bottom')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('gd-back-to-bottom'))
    expect(pane.scrollTop).toBe(1200)
    expect(screen.queryByTestId('gd-back-to-bottom')).not.toBeInTheDocument()
  })

  it('persists the reveal pace across mounts', async () => {
    const api = await mountDrill({ fakeTimers: false })
    const select = screen.getByLabelText('Reveal pace')
    expect(select).toHaveValue('150')

    fireEvent.change(select, { target: { value: '120' } })
    expect(select).toHaveValue('120')

    cleanup()
    render(<ScenarioDrillView sessionId="test-session" api={api} t={enT} />)
    await screen.findByRole('heading', {
      level: 2,
      name: 'Opening summary on bus fleet turnaround bottlenecks',
    })
    expect(screen.getByLabelText('Reveal pace')).toHaveValue('120')
  })

  it('uses the Host default pace until this browser stores its own choice', async () => {
    const api = await mountDrill({ fakeTimers: false, preferences: { defaultWpm: 180 } })
    await waitFor(() => { expect(screen.getByLabelText('Reveal pace')).toHaveValue('180') })

    cleanup()
    writeRevealWpm(120)
    render(<ScenarioDrillView sessionId="test-session" api={api} t={enT} />)
    await screen.findByRole('heading', {
      level: 2,
      name: 'Opening summary on bus fleet turnaround bottlenecks',
    })
    // The stored choice owns the pace; the Host default only fills the gap.
    expect(screen.getByLabelText('Reveal pace')).toHaveValue('120')
  })
})
