/**
 * Left-tree derivations: attempt scores, per-scenario progress, the overview
 * strip, the four sort modes, and the practiced filter. Pure functions over
 * `DrillAttempt` records — no stats table exists to fall out of sync.
 */
import { describe, expect, it } from 'vitest'
import type { DrillAttempt } from '../src/attempt/model'
import type { ScenarioSummary } from '../src/deck/view'
import {
  ATTEMPT_SORT_MODES,
  attemptScore,
  averageWaitTone,
  formatTimestamp,
  overviewMetrics,
  progressByScenario,
  scoreRatio,
  scoreTone,
  sortScenarios,
  visibleScenarios,
} from '../src/client/attempt-stats'

function scenario(id: string, order: number, likelihood: number): ScenarioSummary {
  return {
    id,
    order,
    title: `Scenario ${id}`,
    stage: 'stage1',
    likelihood,
    speakingCardCount: 2,
  }
}

function attempt(overrides: Partial<DrillAttempt> = {}): DrillAttempt {
  return {
    id: overrides.id ?? 'attempt-1',
    deckId: 'sample-deck',
    scenarioId: 'a',
    parentSessionId: 'outer-session',
    scenarioSnapshot: {
      title: 'Scenario a',
      stage: 'stage1',
      latestTurnSpeaker: 'Host',
      latestTurnText: 'Turn.',
      latestTurnRevealedText: 'Turn.',
      interruptedEarly: false,
    },
    status: 'completed',
    createdAt: '2026-01-02T03:04:05.000Z',
    lastActiveAt: '2026-01-02T03:04:05.000Z',
    waitTimeMs: 1200,
    speakingTimeMs: 40_000,
    inputMode: 'text',
    editedTranscript: 'Response.',
    sessionId: 'session-1',
    followUpCount: 0,
    evaluation: { overallSummary: '', dimensions: [], rawMarkdown: '' },
    ...overrides,
  }
}

describe('attempt scoring', () => {
  it('sums the rubric dimension scores of a completed attempt', () => {
    expect(attemptScore(attempt({
      evaluation: {
        overallSummary: '',
        dimensions: [
          { key: 'content', label: 'Content', score: 6, comment: '' },
          { key: 'language', label: 'Language', score: 5, comment: '' },
          { key: 'task', label: 'Task', comment: '' },
        ],
        rawMarkdown: '',
      },
    }))).toBe(11)
  })

  it('reports no score while an attempt is unfinished or unscored', () => {
    expect(attemptScore(attempt({ status: 'submitting', evaluation: undefined }))).toBeUndefined()
    expect(attemptScore(attempt({ status: 'failed', failureReason: 'coach_error' }))).toBeUndefined()
    expect(attemptScore(attempt())).toBeUndefined()
  })

  it('scales a score against the deck rubric and clamps overflow', () => {
    expect(scoreRatio(12, 15)).toBe(0.8)
    expect(scoreRatio(6, 15)).toBe(0.4)
    expect(scoreRatio(18, 15)).toBe(1)
    expect(scoreRatio(0, 15)).toBe(0)
  })

  it('colours a ratio green, amber, or red at the documented thresholds', () => {
    expect(scoreTone(0.8)).toBe('green')
    expect(scoreTone(0.6)).toBe('amber')
    expect(scoreTone(0.59)).toBe('red')
    expect(averageWaitTone(2000)).toBe('green')
    expect(averageWaitTone(2001)).toBe('amber')
  })
})

describe('scenario progress', () => {
  const scenarios = [scenario('a', 1, 5), scenario('b', 2, 3)]

  it('counts attempts, completed turns, and reads the newest score and wait', () => {
    const progress = progressByScenario([
      attempt({ id: 'a-1', scenarioId: 'a', status: 'failed', waitTimeMs: 900, createdAt: '2026-01-02T03:00:00.000Z' }),
      attempt({
        id: 'a-2',
        scenarioId: 'a',
        waitTimeMs: 1400,
        createdAt: '2026-01-03T03:00:00.000Z',
        evaluation: {
          overallSummary: '',
          dimensions: [{ key: 'content', label: 'Content', score: 9, comment: '' }],
          rawMarkdown: '',
        },
      }),
      attempt({ id: 'b-1', scenarioId: 'b', status: 'submitting', evaluation: undefined }),
      attempt({ id: 'orphan', scenarioId: 'gone' }),
    ], scenarios.map(entry => entry.id))

    expect(progress.get('a')).toEqual({
      attemptCount: 2,
      completedCount: 1,
      latestScore: 9,
      latestWaitMs: 1400,
      lastPracticedAt: '2026-01-03T03:00:00.000Z',
      practiced: true,
    })
    expect(progress.get('b')).toEqual({
      attemptCount: 1,
      completedCount: 0,
      latestWaitMs: 1200,
      lastPracticedAt: '2026-01-02T03:04:05.000Z',
      practiced: false,
    })
    expect(progress.has('gone')).toBe(false)
  })

  it('derives the overview strip from the same records', () => {
    const attempts = [
      attempt({ id: 'a-1', scenarioId: 'a', waitTimeMs: 1200 }),
      attempt({ id: 'a-2', scenarioId: 'a', waitTimeMs: 800 }),
      attempt({ id: 'b-1', scenarioId: 'b', status: 'submitting', evaluation: undefined, waitTimeMs: 1000 }),
    ]
    const metrics = overviewMetrics(scenarios, progressByScenario(attempts, ['a', 'b']), attempts)
    expect(metrics.practiced).toBe(1)
    expect(metrics.total).toBe(2)
    expect(metrics.averageWaitMs).toBe(1000)
    expect(metrics.recentAverageScore).toBeUndefined()
  })

  it('averages the five newest completed scores and ignores unfinished ones', () => {
    const attempts = [1, 2, 3, 4, 5, 6].map(index => attempt({
      id: `a-${index}`,
      scenarioId: 'a',
      createdAt: `2026-01-0${index}T00:00:00.000Z`,
      evaluation: {
        overallSummary: '',
        dimensions: [{ key: 'content', label: 'Content', score: index, comment: '' }],
        rawMarkdown: '',
      },
    }))
    const metrics = overviewMetrics(scenarios, progressByScenario(attempts, ['a', 'b']), [
      ...attempts,
      attempt({ id: 'b-1', scenarioId: 'b', status: 'submitting', evaluation: undefined }),
    ])
    // The five newest scores are 6, 5, 4, 3, 2.
    expect(metrics.recentAverageScore).toBe(4)
    expect(metrics.practiced).toBe(1)
  })
})

describe('scenario sorting', () => {
  const scenarios = [scenario('a', 1, 5), scenario('b', 2, 3), scenario('c', 3, 4), scenario('d', 4, 2)]
  const scored = (id: string, scenarioId: string, score: number, waitTimeMs: number, createdAt: string): DrillAttempt =>
    attempt({
      id,
      scenarioId,
      waitTimeMs,
      createdAt,
      lastActiveAt: createdAt,
      evaluation: {
        overallSummary: '',
        dimensions: [{ key: 'content', label: 'Content', score, comment: '' }],
        rawMarkdown: '',
      },
    })
  const attempts = [
    scored('b-1', 'b', 12, 1500, '2026-01-02T00:00:00.000Z'),
    scored('c-1', 'c', 4, 3000, '2026-01-03T00:00:00.000Z'),
    scored('d-1', 'd', 4, 1000, '2026-01-04T00:00:00.000Z'),
  ]
  const progress = progressByScenario(attempts, scenarios.map(entry => entry.id))

  it('exposes the four documented modes', () => {
    expect(ATTEMPT_SORT_MODES).toEqual(['likelihood', 'weakest', 'recent', 'order'])
  })

  it('sorts by likelihood descending, breaking ties by card order', () => {
    expect(sortScenarios(scenarios, 'likelihood', progress).map(entry => entry.id)).toEqual(['a', 'c', 'b', 'd'])
  })

  it('sorts by card order ascending', () => {
    expect(sortScenarios(scenarios, 'order', progress).map(entry => entry.id)).toEqual(['a', 'b', 'c', 'd'])
  })

  it('sorts the weakest first: unpracticed, then lowest score, then longest wait', () => {
    expect(sortScenarios(scenarios, 'weakest', progress).map(entry => entry.id)).toEqual(['a', 'c', 'd', 'b'])
  })

  it('sorts the most recently practiced first and unpracticed last', () => {
    expect(sortScenarios(scenarios, 'recent', progress).map(entry => entry.id)).toEqual(['d', 'c', 'b', 'a'])
  })

  it('hides practiced scenarios but keeps the one being viewed', () => {
    expect(visibleScenarios(scenarios, progress, true, undefined).map(entry => entry.id)).toEqual(['a'])
    expect(visibleScenarios(scenarios, progress, true, 'b').map(entry => entry.id)).toEqual(['a', 'b'])
    expect(visibleScenarios(scenarios, progress, false, undefined).map(entry => entry.id)).toEqual(['a', 'b', 'c', 'd'])
  })
})

describe('attempt timestamps', () => {
  it('renders a stored ISO stamp as a stable minute-precision label', () => {
    expect(formatTimestamp('2026-01-02T03:04:05.000Z')).toBe('2026-01-02 03:04')
  })
})
