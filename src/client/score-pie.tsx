/**
 * `16×16` pie-chart score icon. The wedge is the fraction of the deck rubric an
 * attempt earned, so the icon stays truthful when a deck's `maxTotalScore`
 * changes; an unpracticed card keeps a dashed hollow ring.
 */
import type { ReactNode } from 'react'
import { scoreRatio, scoreTone } from './attempt-stats'
import styles from './ScenarioDrillView.module.css'

const RADIUS = 6.5
const CENTER = 8

export interface ScorePieProps {
  /** Whether the card has at least one completed attempt. */
  practiced: boolean
  /** Total rubric score of the newest completed attempt, when it carried one. */
  score?: number
  /** Rubric ceiling declared by the deck. */
  maxTotalScore: number
  /** Localized accessible label, e.g. "Score 12 of 15". */
  label: string
}

/**
 * Render the mastery wedge for one scenario.
 *
 * @param props - practiced state, score, rubric ceiling, and the accessible label.
 * @returns the SVG icon.
 */
export function ScorePie({ practiced, score, maxTotalScore, label }: ScorePieProps): ReactNode {
  const ratio = score === undefined ? 0 : scoreRatio(score, maxTotalScore)
  return (
    <svg
      className={styles.scorePie}
      data-testid="gd-score-pie"
      data-practiced={practiced ? 'true' : 'false'}
      data-tone={score === undefined ? undefined : scoreTone(ratio)}
      width={16}
      height={16}
      viewBox="0 0 16 16"
      role="img"
      aria-label={label}
    >
      <circle className={styles.scorePieTrack} cx={CENTER} cy={CENTER} r={RADIUS} />
      {ratio > 0 ? <path className={styles.scorePieWedge} d={wedgePath(ratio)} /> : null}
    </svg>
  )
}

/** Clockwise wedge from twelve o'clock; a full ratio closes the whole disc. */
function wedgePath(ratio: number): string {
  const angle = ratio * 2 * Math.PI
  const x = CENTER + RADIUS * Math.sin(angle)
  const y = CENTER - RADIUS * Math.cos(angle)
  const largeArc = ratio > 0.5 ? 1 : 0
  return `M${CENTER} ${CENTER} L${CENTER} ${CENTER - RADIUS} A${RADIUS} ${RADIUS} 0 ${largeArc} 1 ${x} ${y} Z`
}
