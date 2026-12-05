import { describe, expect, it } from 'vitest'

import {
  createDrillState,
  formatSeconds,
  isArrowBlocked,
  reduceDrill,
  revealDelayMs,
  revealedText,
  speakingBand,
  waitBand,
  type DrillState,
} from '../src/client/drill/machine.js'

/**
 * Word list of the fixture turn: seven words with one clause pause after
 * `three,` and one sentence pause after `five.`.
 */
const TURN = 'One two three, four five. Six seven'

/** A drill that just entered `comprehending` at `now`. */
function start(now = 1_000): DrillState {
  return createDrillState({ scenarioId: 'sc-02', latestTurnText: TURN, wpm: 150, now })
}

/** Reveal words until the machine leaves `revealing`, as the view's timer would. */
function revealAll(state: DrillState): DrillState {
  let current = state
  for (let step = 0; step < 40 && current.phase === 'revealing'; step += 1) {
    current = reduceDrill(current, { type: 'advanceReveal', now: current.phaseEnteredAt + 400 })
  }
  return current
}

describe('Scenario Drill machine', () => {
  it('records silent comprehension time when the reader finishes reading', () => {
    const state = reduceDrill(start(1_000), { type: 'finishComprehending', now: 7_500 })

    expect(state.phase).toBe('revealing')
    expect(state.comprehensionTimeMs).toBe(6_500)
    expect(revealedText(state)).toBe('')
    expect(state.submission).toBeNull()
  })

  it('reveals the latest turn one word at a time and then starts the response timer', () => {
    const revealing = reduceDrill(start(), { type: 'finishComprehending', now: 1_100 })

    const firstWord = reduceDrill(revealing, { type: 'advanceReveal', now: 1_220 })
    expect(revealedText(firstWord)).toBe('One')

    const secondWord = reduceDrill(firstWord, { type: 'advanceReveal', now: 1_620 })
    expect(revealedText(secondWord)).toBe('One two')

    const waiting = revealAll(secondWord)
    expect(waiting.phase).toBe('waiting')
    expect(revealedText(waiting)).toBe(TURN)
    expect(waiting.waitTimeMs).toBe(0)
    expect(waiting.speakingTimeMs).toBe(0)
  })

  it('paces reveal by the persisted words per minute with punctuation pauses', () => {
    const revealing = reduceDrill(start(), { type: 'finishComprehending', now: 2_000 })
    const delays: number[] = []
    let current = revealing
    for (let step = 0; step < 6; step += 1) {
      delays.push(revealDelayMs(current))
      current = reduceDrill(current, { type: 'advanceReveal', now: 2_000 })
    }

    // First word appears fast, ordinary words take 60000/150 ms, and punctuation
    // holds a little longer before the next word streams in.
    expect(delays).toEqual([120, 400, 400, 600, 400, 960])
  })

  it('skips the reveal straight to waiting without moving the turn backwards', () => {
    const revealing = reduceDrill(start(), { type: 'finishComprehending', now: 1_100 })
    const partial = reduceDrill(revealing, { type: 'advanceReveal', now: 1_220 })

    const waiting = reduceDrill(partial, { type: 'skipReveal', now: 1_400 })
    expect(waiting.phase).toBe('waiting')
    expect(revealedText(waiting)).toBe(TURN)
    expect(waiting.revealedWordCount).toBe(7)
  })

  it('measures wait latency and freezes it when speaking starts', () => {
    const waiting = reduceDrill(
      reduceDrill(reduceDrill(start(), { type: 'finishComprehending', now: 1_100 }), {
        type: 'skipReveal',
        now: 1_400,
      }),
      { type: 'tickWait', waitTimeMs: 900 },
    )

    const speaking = reduceDrill(waiting, { type: 'startSpeaking', waitTimeMs: 1_180, now: 2_580 })
    expect(speaking.phase).toBe('speaking')
    expect(speaking.waitTimeMs).toBe(1_180)
    expect(speaking.speakingTimeMs).toBe(0)

    const later = reduceDrill(speaking, { type: 'tickSpeaking', speakingTimeMs: 41_000 })
    expect(later.waitTimeMs).toBe(1_180)
    expect(later.speakingTimeMs).toBe(41_000)
  })

  it('ignores a jump-in during the 300ms reveal debounce', () => {
    const revealing = reduceDrill(start(), { type: 'finishComprehending', now: 1_000 })
    const tooEarly = reduceDrill(revealing, { type: 'interruptReveal', now: 1_299 })

    expect(tooEarly.phase).toBe('revealing')
    expect(tooEarly.notice).toBe('reveal_debounced')
    expect(tooEarly.interruptedEarly).toBe(false)
    expect(tooEarly.waitTimeMs).toBe(0)
  })

  it('freezes the revealed prefix and zeroes the wait when jumping in early', () => {
    const revealing = reduceDrill(start(), { type: 'finishComprehending', now: 1_000 })
    const twoWords = reduceDrill(reduceDrill(revealing, { type: 'advanceReveal', now: 1_100 }), {
      type: 'advanceReveal',
      now: 1_500,
    })

    const speaking = reduceDrill(twoWords, { type: 'interruptReveal', now: 1_700 })
    expect(speaking.phase).toBe('speaking')
    expect(speaking.interruptedEarly).toBe(true)
    expect(speaking.waitTimeMs).toBe(0)
    expect(speaking.speakingTimeMs).toBe(0)
    expect(revealedText(speaking)).toBe('One two')

    // The remaining words stay hidden even though the timer keeps running.
    const later = reduceDrill(speaking, { type: 'tickSpeaking', speakingTimeMs: 4_000 })
    expect(revealedText(later)).toBe('One two')
  })

  it('survives a jump-in at exactly the debounce boundary', () => {
    const revealing = reduceDrill(start(), { type: 'finishComprehending', now: 1_000 })
    expect(reduceDrill(revealing, { type: 'interruptReveal', now: 1_300 }).phase).toBe('speaking')
  })

  it('maps wait and speaking durations onto the documented colour bands', () => {
    expect([0, 2_000, 2_001, 4_000, 4_001].map(waitBand)).toEqual([
      'green',
      'green',
      'amber',
      'amber',
      'red',
    ])
    expect([0, 29_999, 30_000, 60_000, 60_001, 90_000, 90_001, 120_000].map(speakingBand)).toEqual([
      'neutral',
      'neutral',
      'green',
      'green',
      'amber',
      'amber',
      'red',
      'red',
    ])
  })

  it('formats tenths of a second like the monospace timer', () => {
    expect([0, 1_240, 59_990, 120_000].map(formatSeconds)).toEqual(['0.0s', '1.2s', '60.0s', '120.0s'])
  })

  it('hands the finished turn to the submission port with its timings', () => {
    const revealing = reduceDrill(start(1_000), { type: 'finishComprehending', now: 4_000 })
    const waiting = reduceDrill(reduceDrill(revealing, { type: 'advanceReveal', now: 4_100 }), {
      type: 'skipReveal',
      now: 4_200,
    })
    const speaking = reduceDrill(waiting, { type: 'startSpeaking', waitTimeMs: 1_650, now: 5_850 })
    const later = reduceDrill(speaking, { type: 'tickSpeaking', speakingTimeMs: 47_300 })

    const submitted = reduceDrill(later, { type: 'finishSpeaking', transcript: '  My answer.  ', now: 53_150 })
    expect(submitted.phase).toBe('evaluating')
    expect(submitted.submission).toEqual({
      scenarioId: 'sc-02',
      editedTranscript: 'My answer.',
      comprehensionTimeMs: 3_000,
      waitTimeMs: 1_650,
      speakingTimeMs: 47_300,
      interruptedEarly: false,
      latestTurnRevealedText: TURN,
      inputMode: 'text',
    })
  })

  it('keeps an empty answer in speaking with a notice instead of submitting it', () => {
    const speaking = reduceDrill(
      reduceDrill(reduceDrill(start(), { type: 'finishComprehending', now: 1_100 }), {
        type: 'skipReveal',
        now: 1_400,
      }),
      { type: 'startSpeaking', waitTimeMs: 800, now: 2_200 },
    )

    const blocked = reduceDrill(speaking, { type: 'finishSpeaking', transcript: '   ', now: 3_000 })
    expect(blocked.phase).toBe('speaking')
    expect(blocked.submission).toBeNull()
    expect(blocked.notice).toBe('empty_response')
  })

  it('blocks arrow navigation only while an attempt is in flight', () => {
    expect((['comprehending', 'revealing', 'waiting', 'evaluating', 'failed'] as const)
      .filter(isArrowBlocked)).toEqual([])
    expect((['speaking', 'transcribing', 'editing'] as const).every(isArrowBlocked)).toBe(true)
  })

  it('keeps the chosen pace on the drill so the next reveal uses it', () => {
    const revealing = reduceDrill(reduceDrill(start(), { type: 'finishComprehending', now: 1_000 }), {
      type: 'setWpm',
      wpm: 180,
    })

    expect(revealing.wpm).toBe(180)
    expect(revealing.revealedWordCount).toBe(0)
    expect(revealDelayMs(reduceDrill(revealing, { type: 'advanceReveal', now: 1_100 }))).toBe(333)
  })

  it('turns a failed evaluation into a retryable phase and back', () => {
    const evaluating = reduceDrill(
      reduceDrill(reduceDrill(start(), { type: 'finishComprehending', now: 1_100 }), {
        type: 'skipReveal',
        now: 1_400,
      }),
      { type: 'startSpeaking', waitTimeMs: 750, now: 2_000 },
    )
    const submitted = reduceDrill(evaluating, { type: 'finishSpeaking', transcript: 'Answer', now: 3_000 })
    expect(submitted.phase).toBe('evaluating')

    const failed = reduceDrill(submitted, { type: 'evaluationFailed', now: 4_000 })
    expect(failed.phase).toBe('failed')
    // The answered turn and its timings survive the failure.
    expect(failed.speakingTimeMs).toBe(submitted.speakingTimeMs)
    expect(failed.submission).toBe(submitted.submission)

    expect(reduceDrill(failed, { type: 'evaluationResumed', now: 5_000 }).phase).toBe('evaluating')
    // A failure cannot reopen an abandoned drill, and a retry cannot skip a failure.
    expect(reduceDrill(submitted, { type: 'evaluationResumed', now: 4_000 }).phase).toBe('evaluating')
    expect(reduceDrill(start(), { type: 'evaluationFailed', now: 4_000 }).phase).toBe('comprehending')
  })

  it('auto-stops the formal turn at 120 seconds', () => {
    const speaking = reduceDrill(
      reduceDrill(reduceDrill(start(), { type: 'finishComprehending', now: 1_100 }), {
        type: 'skipReveal',
        now: 1_400,
      }),
      { type: 'startSpeaking', waitTimeMs: 750, now: 2_000 },
    )

    const capped = reduceDrill(speaking, { type: 'tickSpeaking', speakingTimeMs: 150_000 })
    expect(capped.speakingTimeMs).toBe(120_000)
    expect(capped.phase).toBe('speaking')
  })
})
