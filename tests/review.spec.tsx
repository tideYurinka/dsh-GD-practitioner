// @vitest-environment jsdom
/**
 * Client seam: submitting a turn persists an attempt, renders the streaming
 * three-section review without the trailing JSON block, survives a card
 * switch, and recovers a failed review through one click.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { afterEach, describe, expect, it } from 'vitest'
import type { AttemptStreamEvent, DrillAttempt, FollowUpStreamEvent, SubmitDrillAttempt } from '../src/attempt/model'
import { ScenarioDrillView } from '../src/client/ScenarioDrillView'
import type { GdPracticeApi } from '../src/client/api'
import { en, NS, type ViewKey } from '../src/client/locale'
import { fileBackedApi } from './helpers/fixture'
import { createWorkspace, type TestWorkspace } from './helpers/workspace'

const REVIEW = [
  '## Overall',
  '',
  'The response is 3/6: the trade-off is named but the metric is missing.',
  '',
  '## Upgrades',
  '',
  '- "the trade off is grid load" → "the real constraint is depot grid capacity"',
  '',
  '## Polished spoken version',
  '',
  'The trade-off is real, and the deciding metric is depot grid capacity.',
].join('\n')

const PARTIAL_REVIEW = REVIEW.slice(0, REVIEW.indexOf('## Polished spoken version')).trimEnd()

const enT: PropsLocale<typeof NS>['t'] = (key, params) => (en[key as ViewKey] ?? key)
  .replace(/\{(\w+)\}/g, (_match, name: string) => String(params?.[name] ?? ''))

function drill(): HTMLElement {
  return screen.getByTestId('gd-drill')
}

/** One controllable attempt stream the scripted Host hands to the view. */
class ControlledStream {
  constructor(private readonly onEvent?: (event: AttemptStreamEvent) => void) {}
  private readonly queue: AttemptStreamEvent[] = []
  private wake: (() => void) | undefined
  private closed = false
  private failure: Error | undefined

  push(event: AttemptStreamEvent): void {
    this.onEvent?.(event)
    this.queue.push(event)
    this.wake?.()
    this.wake = undefined
  }

  close(): void {
    this.closed = true
    this.wake?.()
    this.wake = undefined
  }

  fail(error: Error): void {
    this.failure = error
    this.wake?.()
    this.wake = undefined
  }

  async *iterate(signal?: AbortSignal): AsyncIterable<AttemptStreamEvent> {
    const stop = (): void => {
      this.wake?.()
      this.wake = undefined
    }
    signal?.addEventListener('abort', stop)
    try {
      while (true) {
        while (this.queue.length > 0) {
          yield this.queue.shift() as AttemptStreamEvent
        }
        if (this.failure !== undefined) throw this.failure
        if (this.closed || signal?.aborted === true) return
        await new Promise<void>((resolve) => { this.wake = resolve })
      }
    } finally {
      signal?.removeEventListener('abort', stop)
    }
  }
}

interface ScriptedApi {
  readonly api: GdPracticeApi
  readonly submitted: SubmitDrillAttempt[]
  readonly retried: string[]
  readonly released: string[]
  readonly questions: Array<{ attemptId: string; text: string }>
  readonly signals: Map<string, AbortSignal | undefined>
  answer(attemptId: string, frames: FollowUpStreamEvent[]): void
  /** Re-render the mounted view, e.g. to open historical playback. */
  rerender?: (props: { openAttemptId?: string }) => void
  stream(attemptId: string): ControlledStream
  failSubmissions(times: number): void
  failRetries(times: number): void
  replaceStream(attemptId: string): void
}

function attemptOf(input: SubmitDrillAttempt, id: string): DrillAttempt {
  const now = new Date().toISOString()
  return {
    id,
    deckId: input.deckId,
    scenarioId: input.scenarioId,
    parentSessionId: input.parentSessionId,
    scenarioSnapshot: {
      title: 'Opening summary on bus fleet turnaround bottlenecks',
      stage: 'stage1',
      latestTurnSpeaker: 'Host / Prompt',
      latestTurnText: 'The main operational trade-off.',
      latestTurnRevealedText: input.latestTurnRevealedText,
      interruptedEarly: input.interruptedEarly,
    },
    status: 'submitting',
    createdAt: now,
    lastActiveAt: now,
    ...input.comprehensionTimeMs === undefined ? {} : { comprehensionTimeMs: input.comprehensionTimeMs },
    waitTimeMs: input.waitTimeMs,
    speakingTimeMs: input.speakingTimeMs,
    inputMode: input.inputMode,
    ...input.rawTranscript === undefined ? {} : { rawTranscript: input.rawTranscript },
    editedTranscript: input.editedTranscript,
    sessionId: `session-${id}`,
    followUpCount: 0,
  }
}

/** Deck browsing stays real; attempts and their streams are scripted. */
function scriptedApi(root: string, decksRoot: string): ScriptedApi {
  const base = fileBackedApi(root, decksRoot)
  const attempts = new Map<string, DrillAttempt>()
  const streams = new Map<string, ControlledStream>()
  const signals = new Map<string, AbortSignal | undefined>()
  const submitted: SubmitDrillAttempt[] = []
  const retried: string[] = []
  const released: string[] = []
  const questions: Array<{ attemptId: string; text: string }> = []
  const answers = new Map<string, FollowUpStreamEvent[]>()
  let counter = 0
  let submitFailures = 0
  let retryFailures = 0
  /** Keep the store aligned with terminal snapshots the scripted Host publishes. */
  const record = (event: AttemptStreamEvent): void => {
    if (event.type === 'attempt') attempts.set(event.attempt.id, event.attempt)
  }

  const api: GdPracticeApi = {
    getPreferences: base.getPreferences,
    listDecks: base.listDecks,
    reloadDecks: base.reloadDecks,
    getDeckOverview: base.getDeckOverview,
    getScenarioDetail: base.getScenarioDetail,
    getSourceExcerpt: base.getSourceExcerpt,
    listAttempts: base.listAttempts,
    async submitDrillAttempt(input) {
      if (submitFailures > 0) {
        submitFailures -= 1
        throw new Error('submit exploded')
      }
      submitted.push(input)
      const id = `attempt-${++counter}`
      const attempt = attemptOf(input, id)
      attempts.set(id, attempt)
      streams.set(id, new ControlledStream(record))
      return attempt
    },
    async retryDrillAttempt(attemptId) {
      retried.push(attemptId)
      if (retryFailures > 0) {
        retryFailures -= 1
        throw new Error(`attempt "${attemptId}" is submitting, not failed`)
      }
      const current = attempts.get(attemptId)
      if (current === undefined) throw new Error(`attempt "${attemptId}" is not stored`)
      const next: DrillAttempt = { ...current, status: 'submitting', failureReason: undefined }
      attempts.set(attemptId, next)
      streams.set(attemptId, new ControlledStream(record))
      return next
    },
    async releaseAttemptHandle(attemptId) {
      released.push(attemptId)
      return false
    },
    async deleteDrillAttempt(attemptId) {
      attempts.delete(attemptId)
      return true
    },
    followStore(deckId, followSignal) {
      return base.followStore(deckId, followSignal)
    },
    async getAttemptDetail(attemptId) {
      const attempt = attempts.get(attemptId)
      if (attempt === undefined) throw new Error(`attempt "${attemptId}" is not stored`)
      return { attempt, followUps: [] }
    },
    async *sendFollowUp(attemptId, text) {
      questions.push({ attemptId, text })
      for (const frame of answers.get(attemptId) ?? []) yield frame
    },
    async updateAttemptNote(attemptId, note) {
      const current = attempts.get(attemptId)
      if (current === undefined) throw new Error(`attempt "${attemptId}" is not stored`)
      const next = { ...current }
      if (note.trim() === '') delete next.userNote
      else next.userNote = note
      attempts.set(attemptId, next)
      return next
    },
    followAttemptStream(attemptId, signal) {
      signals.set(attemptId, signal)
      const stream = streams.get(attemptId)
      if (stream === undefined) throw new Error(`attempt "${attemptId}" has no stream`)
      return stream.iterate(signal)
    },
  }

  return {
    api,
    submitted,
    retried,
    released,
    questions,
    signals,
    answer(attemptId: string, frames: FollowUpStreamEvent[]) {
      answers.set(attemptId, frames)
    },
    stream(attemptId: string) {
      const stream = streams.get(attemptId)
      if (stream === undefined) throw new Error(`attempt "${attemptId}" has no stream`)
      return stream
    },
    failSubmissions(times: number) {
      submitFailures = times
    },
    failRetries(times: number) {
      retryFailures = times
    },
    replaceStream(attemptId: string) {
      streams.set(attemptId, new ControlledStream())
    },
  }
}

describe('Scenario Drill attempt review', () => {
  let workspace: TestWorkspace | undefined

  afterEach(async () => {
    cleanup()
    await workspace?.cleanup()
    workspace = undefined
  })

  async function mount(): Promise<ScriptedApi> {
    workspace = await createWorkspace()
    const scripted = scriptedApi(workspace.root, workspace.decksRoot)
    const view = render(<ScenarioDrillView api={scripted.api} sessionId="outer-session" t={enT} />)
    scripted.rerender = (props) => {
      view.rerender(
        <ScenarioDrillView api={scripted.api} sessionId="outer-session" t={enT} {...props} />,
      )
    }
    await screen.findByRole('heading', {
      level: 2,
      name: 'Opening summary on bus fleet turnaround bottlenecks',
    })
    return scripted
  }

  /** Read the opening turn through the drill loop and submit a typed response. */
  function submitTurn(): void {
    fireEvent.keyDown(drill(), { key: ' ' })
    fireEvent.click(screen.getByRole('button', { name: 'Skip reveal' }))
    fireEvent.keyDown(drill(), { key: ' ' })
    const box = screen.getByRole('textbox')
    fireEvent.change(box, { target: { value: 'Actually, the trade-off is grid capacity.' } })
    fireEvent.keyDown(box, { key: 'Enter' })
  }

  it('persists the submission and streams the three-section review without the JSON block', async () => {
    const scripted = await mount()
    submitTurn()

    await waitFor(() => { expect(scripted.submitted).toHaveLength(1) })
    expect(scripted.submitted[0]).toMatchObject({
      deckId: 'sample-deck',
      scenarioId: 'sc-01-opening-summary',
      parentSessionId: 'outer-session',
      inputMode: 'text',
      editedTranscript: 'Actually, the trade-off is grid capacity.',
    })

    const panel = await screen.findByTestId('gd-review-panel')
    expect(panel).toHaveAttribute('data-status', 'submitting')
    expect(within(panel).getByRole('status')).toHaveTextContent('The Coach is reviewing your response…')
    expect(drill()).toHaveAttribute('data-phase', 'evaluating')

    // Frame 1: the first two sections arrive while the turn is still streaming.
    await act(async () => {
      scripted.stream('attempt-1').push({ type: 'markdown', markdown: PARTIAL_REVIEW })
      await Promise.resolve()
    })
    const review = screen.getByTestId('gd-review')
    expect(review).toHaveTextContent('Overall')
    expect(review).toHaveTextContent('The response is 3/6')
    expect(review).toHaveTextContent('the real constraint is depot grid capacity')
    expect(review).not.toHaveTextContent('Polished spoken version')

    // Frame 2: the third section arrives; nothing already rendered is blanked,
    // so the panel grows in place instead of flickering between frames.
    await act(async () => {
      scripted.stream('attempt-1').push({ type: 'markdown', markdown: REVIEW })
      await Promise.resolve()
    })
    expect(screen.getByTestId('gd-review')).toHaveTextContent('The response is 3/6')
    expect(screen.getByTestId('gd-review')).toHaveTextContent('the real constraint is depot grid capacity')
    expect(screen.getByTestId('gd-review')).toHaveTextContent('Polished spoken version')
    expect(screen.getByTestId('gd-review').textContent).not.toContain('```')

    // Completion: the whole fence is stripped and the attempt is terminal.
    await act(async () => {
      scripted.stream('attempt-1').push({
        type: 'attempt',
        attempt: {
          ...attemptOf(scripted.submitted[0] as SubmitDrillAttempt, 'attempt-1'),
          status: 'completed',
          evaluation: {
            overallSummary: 'Names the trade-off but not the metric.',
            dimensions: [{ key: 'task_response', label: 'Task response', score: 3, comment: 'Add a metric.' }],
            rawMarkdown: REVIEW,
          },
        },
      })
      scripted.stream('attempt-1').close()
      await Promise.resolve()
    })
    expect(panel).toHaveAttribute('data-status', 'completed')
    expect(screen.queryByText(/```/)).not.toBeInTheDocument()
    await waitFor(() => { expect(scripted.released).toContain('attempt-1') })
  })

  it('keeps evaluating in the background when switching cards and releases the handle at turn end', async () => {
    const scripted = await mount()
    submitTurn()
    const panel = await screen.findByTestId('gd-review-panel')

    fireEvent.keyDown(drill(), { key: 'ArrowRight' })
    expect(await screen.findByRole('heading', {
      level: 2,
      name: 'Challenging an overstated fast-charging efficiency claim',
    })).toBeInTheDocument()
    expect(scripted.signals.get('attempt-1')?.aborted).toBe(false)

    await act(async () => {
      scripted.stream('attempt-1').push({ type: 'markdown', markdown: REVIEW })
      scripted.stream('attempt-1').push({
        type: 'attempt',
        attempt: {
          ...attemptOf(scripted.submitted[0] as SubmitDrillAttempt, 'attempt-1'),
          status: 'completed',
          evaluation: { overallSummary: 'Done.', dimensions: [], rawMarkdown: REVIEW },
        },
      })
      scripted.stream('attempt-1').close()
      await Promise.resolve()
    })
    await waitFor(() => { expect(scripted.released).toContain('attempt-1') })

    // Returning to the card shows the completed attempt without re-submitting.
    fireEvent.keyDown(drill(), { key: 'ArrowLeft' })
    expect(await screen.findByRole('heading', {
      level: 2,
      name: 'Opening summary on bus fleet turnaround bottlenecks',
    })).toBeInTheDocument()
    const restored = await screen.findByTestId('gd-review-panel')
    expect(restored).toHaveAttribute('data-status', 'completed')
    expect(within(restored).getByTestId('gd-review')).toHaveTextContent('The trade-off is real')
    expect(scripted.submitted).toHaveLength(1)
    expect(panel).not.toBeInTheDocument()
  })

  it('routes a failed review into the failed phase and retries it with one click', async () => {
    const scripted = await mount()
    submitTurn()
    const panel = await screen.findByTestId('gd-review-panel')

    await act(async () => {
      scripted.stream('attempt-1').push({
        type: 'attempt',
        attempt: {
          ...attemptOf(scripted.submitted[0] as SubmitDrillAttempt, 'attempt-1'),
          status: 'failed',
          failureReason: 'coach_error',
        },
      })
      scripted.stream('attempt-1').close()
      await Promise.resolve()
    })

    expect(panel).toHaveAttribute('data-status', 'failed')
    expect(drill()).toHaveAttribute('data-phase', 'failed')
    expect(screen.getByRole('alert')).toHaveTextContent('The Coach stopped before finishing this review.')
    expect(screen.getByTestId('gd-primary')).toHaveTextContent('Retry review')
    // The speaking timer stays frozen on the submitted turn.
    expect(screen.getByTestId('gd-timer')).not.toHaveTextContent('0.0s')

    // The dock's Space shortcut retries the same saved turn.
    fireEvent.keyDown(drill(), { key: ' ' })
    await waitFor(() => { expect(scripted.retried).toEqual(['attempt-1']) })
    await waitFor(() => { expect(drill()).toHaveAttribute('data-phase', 'evaluating') })
    expect(screen.getByTestId('gd-primary')).toHaveTextContent('Submitted')

    await act(async () => {
      scripted.stream('attempt-1').push({ type: 'markdown', markdown: REVIEW })
      scripted.stream('attempt-1').push({
        type: 'attempt',
        attempt: {
          ...attemptOf(scripted.submitted[0] as SubmitDrillAttempt, 'attempt-1'),
          status: 'completed',
          evaluation: { overallSummary: 'Done.', dimensions: [], rawMarkdown: REVIEW },
        },
      })
      scripted.stream('attempt-1').close()
      await Promise.resolve()
    })
    expect(panel).toHaveAttribute('data-status', 'completed')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(scripted.submitted).toHaveLength(1)
  })

  it('offers the same retry when the submission call itself fails', async () => {
    const scripted = await mount()
    scripted.failSubmissions(1)
    submitTurn()

    const panel = await screen.findByTestId('gd-review-panel')
    await waitFor(() => { expect(panel).toHaveAttribute('data-status', 'failed') })
    expect(screen.getByRole('alert')).toHaveTextContent('submit exploded')
    expect(screen.getByTestId('gd-primary')).toHaveTextContent('Retry review')

    fireEvent.click(screen.getByTestId('gd-retry'))
    await waitFor(() => { expect(scripted.submitted).toHaveLength(1) })
    expect(scripted.retried).toEqual([])

    await act(async () => {
      scripted.stream('attempt-1').push({ type: 'markdown', markdown: REVIEW })
      scripted.stream('attempt-1').close()
      await Promise.resolve()
    })
    expect(panel).toHaveAttribute('data-status', 'submitting')
    expect(screen.getByTestId('gd-review')).toHaveTextContent('The response is 3/6')
  })

  it('renders the persisted review when only a terminal snapshot arrives', async () => {
    const scripted = await mount()
    submitTurn()
    const panel = await screen.findByTestId('gd-review-panel')

    await act(async () => {
      scripted.stream('attempt-1').push({
        type: 'attempt',
        attempt: {
          ...attemptOf(scripted.submitted[0] as SubmitDrillAttempt, 'attempt-1'),
          status: 'completed',
          evaluation: { overallSummary: 'Done.', dimensions: [], rawMarkdown: REVIEW },
        },
      })
      scripted.stream('attempt-1').close()
      await Promise.resolve()
    })

    expect(panel).toHaveAttribute('data-status', 'completed')
    expect(within(panel).getByTestId('gd-review')).toHaveTextContent('The trade-off is real')
    await waitFor(() => { expect(scripted.released).toContain('attempt-1') })
  })

  it('enters follow-up ready after the review and answers a typed follow-up', async () => {
    const scripted = await mount()
    submitTurn()
    await screen.findByTestId('gd-review-panel')

    await act(async () => {
      scripted.stream('attempt-1').push({ type: 'markdown', markdown: REVIEW })
      scripted.stream('attempt-1').push({
        type: 'attempt',
        attempt: {
          ...attemptOf(scripted.submitted[0] as SubmitDrillAttempt, 'attempt-1'),
          status: 'completed',
          evaluation: { overallSummary: 'Done.', dimensions: [], rawMarkdown: REVIEW },
        },
      })
      scripted.stream('attempt-1').close()
      await Promise.resolve()
    })
    await waitFor(() => { expect(drill()).toHaveAttribute('data-phase', 'follow_up_ready') })

    const panel = await screen.findByTestId('gd-follow-up')
    expect(panel).toHaveAttribute('data-phase', 'follow_up_ready')
    expect(screen.getByText('No follow-up questions yet.')).toBeInTheDocument()
    // The dock promotes Space as the next-card shortcut in this phase.
    expect(screen.getByTestId('gd-next')).toHaveTextContent('Space')
    // The official review stays on screen next to the follow-up controls.
    expect(screen.getByTestId('gd-review')).toHaveTextContent('The response is 3/6')

    // A long press opens the draft for typing when the drill runs on keyboard.
    fireEvent.keyDown(drill(), { key: ' ' })
    await new Promise(resolve => { setTimeout(resolve, 400) })
    fireEvent.keyUp(drill(), { key: ' ' })
    await act(async () => { await Promise.resolve() })
    await waitFor(() => { expect(panel).toHaveAttribute('data-phase', 'follow_up_draft') })

    const draft = screen.getByTestId('gd-follow-up-draft')
    fireEvent.click(draft)
    fireEvent.change(draft, { target: { value: 'Which metric anchors the comparison?' } })
    fireEvent.keyDown(draft, { key: 'Enter' })

    await waitFor(() => {
      expect(scripted.questions).toEqual([{
        attemptId: 'attempt-1',
        text: 'Which metric anchors the comparison?',
      }])
    })
    await waitFor(() => { expect(panel).toHaveAttribute('data-phase', 'follow_up_ready') })
    expect(screen.getByTestId('gd-follow-up-history'))
      .toHaveTextContent('Which metric anchors the comparison?')
    expect(screen.getByTestId('gd-review')).toHaveTextContent('The response is 3/6')
  })

  it('short-presses Space in follow-up ready to advance to the next scenario', async () => {
    const scripted = await mount()
    submitTurn()
    await screen.findByTestId('gd-review-panel')
    await act(async () => {
      scripted.stream('attempt-1').push({
        type: 'attempt',
        attempt: {
          ...attemptOf(scripted.submitted[0] as SubmitDrillAttempt, 'attempt-1'),
          status: 'completed',
          evaluation: { overallSummary: 'Done.', dimensions: [], rawMarkdown: REVIEW },
        },
      })
      scripted.stream('attempt-1').close()
      await Promise.resolve()
    })
    await waitFor(() => { expect(drill()).toHaveAttribute('data-phase', 'follow_up_ready') })
    // The live follow-up surface holds the resumed handle; walking away must
    // release it, on top of the release the finished review already made.
    const releases = scripted.released.length

    fireEvent.keyDown(drill(), { key: ' ' })
    await act(async () => { await Promise.resolve() })
    fireEvent.keyUp(drill(), { key: ' ' })

    expect(await screen.findByRole('heading', {
      level: 2,
      name: 'Challenging an overstated fast-charging efficiency claim',
    })).toBeInTheDocument()
    expect(scripted.questions).toEqual([])
    await waitFor(() => { expect(scripted.released.length).toBeGreaterThan(releases) })
  })

  it('re-drills from playback as a clean comprehending cycle, not the finished review', async () => {
    const scripted = await mount()
    submitTurn()
    await screen.findByTestId('gd-review-panel')
    await act(async () => {
      scripted.stream('attempt-1').push({
        type: 'attempt',
        attempt: {
          ...attemptOf(scripted.submitted[0] as SubmitDrillAttempt, 'attempt-1'),
          status: 'completed',
          evaluation: { overallSummary: 'Done.', dimensions: [], rawMarkdown: REVIEW },
        },
      })
      scripted.stream('attempt-1').close()
      await Promise.resolve()
    })
    await waitFor(() => { expect(drill()).toHaveAttribute('data-phase', 'follow_up_ready') })

    // Open the same attempt from history, then re-drill the scenario.
    scripted.rerender?.({ openAttemptId: 'attempt-1' })
    const playback = await screen.findByTestId('gd-playback')
    expect(playback).toHaveAttribute('data-status', 'completed')
    fireEvent.click(await screen.findByTestId('gd-redrill'))

    expect(await screen.findByTestId('gd-drill')).toHaveAttribute('data-phase', 'comprehending')
    // The finished attempt stays in storage but must not haunt the fresh cycle.
    expect(screen.queryByTestId('gd-review-panel')).not.toBeInTheDocument()
    expect(screen.queryByTestId('gd-follow-up')).not.toBeInTheDocument()
    expect(screen.getByTestId('gd-primary')).toHaveTextContent('Reading done')
  })

  it('closes a deleted attempt as terminal instead of offering a dead retry', async () => {
    const scripted = await mount()
    submitTurn()
    const panel = await screen.findByTestId('gd-review-panel')

    await act(async () => {
      scripted.stream('attempt-1').push({
        type: 'attempt',
        attempt: {
          ...attemptOf(scripted.submitted[0] as SubmitDrillAttempt, 'attempt-1'),
          status: 'failed',
          failureReason: 'deleted',
        },
      })
      scripted.stream('attempt-1').close()
      await Promise.resolve()
    })

    expect(panel).toHaveAttribute('data-status', 'failed')
    expect(screen.getByRole('alert')).toHaveTextContent('This attempt was deleted.')
    expect(screen.queryByTestId('gd-retry')).not.toBeInTheDocument()
    expect(screen.getByTestId('gd-primary')).toBeDisabled()
    expect(screen.getByTestId('gd-primary')).toHaveTextContent('Attempt deleted')
  })

  it('resumes a dropped stream on retry instead of stranding the panel', async () => {
    const scripted = await mount()
    submitTurn()
    const panel = await screen.findByTestId('gd-review-panel')

    await act(async () => {
      scripted.stream('attempt-1').push({ type: 'markdown', markdown: PARTIAL_REVIEW })
      scripted.stream('attempt-1').fail(new Error('stream dropped'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(panel).toHaveAttribute('data-status', 'failed') })

    // The Host still owns the attempt, so the retry call is refused; the panel
    // re-attaches to the live stream instead of staying failed forever.
    scripted.failRetries(1)
    scripted.replaceStream('attempt-1')
    fireEvent.keyDown(drill(), { key: ' ' })
    await waitFor(() => { expect(scripted.retried).toEqual(['attempt-1']) })
    await waitFor(() => { expect(panel).toHaveAttribute('data-status', 'submitting') })

    await act(async () => {
      scripted.stream('attempt-1').push({
        type: 'attempt',
        attempt: {
          ...attemptOf(scripted.submitted[0] as SubmitDrillAttempt, 'attempt-1'),
          status: 'completed',
          evaluation: { overallSummary: 'Done.', dimensions: [], rawMarkdown: REVIEW },
        },
      })
      scripted.stream('attempt-1').close()
      await Promise.resolve()
    })
    expect(panel).toHaveAttribute('data-status', 'completed')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})
