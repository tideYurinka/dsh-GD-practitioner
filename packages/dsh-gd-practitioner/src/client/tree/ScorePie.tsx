/**
 * The scenario row's 16×16 score icon: a pie sector scaled against the deck's
 * own rubric maximum, coloured by the acceptance bands, and a dashed hollow
 * circle while nothing has been scored.
 */
import { scoreBand, type ScoreBand } from './model.js'
import styles from './ScenarioTree.module.css'

/** Props of one score icon. */
export interface ScorePieProps {
  /** Scored total, or `null` when this scenario has no evaluated attempt. */
  score: number | null
  /** The deck's rubric maximum; `null` when the deck declares none. */
  maxTotalScore: number | null
  /** Localized accessible description of the score. */
  label: string
}

/** Radius of the icon's drawing circle inside the 16×16 view box. */
const RADIUS = 7
const CENTER = 8
/** Drawn radius of the hollow circle, inside the stroke width. */
const HOLLOW_RADIUS = 6.4

/** The sector path from twelve o'clock clockwise to `fraction` of a turn. */
function sectorPath(fraction: number): string {
  if (fraction >= 1) {
    return `M${CENTER} ${CENTER - RADIUS} A${RADIUS} ${RADIUS} 0 1 1 ${CENTER} ${CENTER + RADIUS}`
      + ` A${RADIUS} ${RADIUS} 0 1 1 ${CENTER} ${CENTER - RADIUS} Z`
  }
  const angle = fraction * Math.PI * 2
  const x = CENTER + RADIUS * Math.sin(angle)
  const y = CENTER - RADIUS * Math.cos(angle)
  const large = fraction > 0.5 ? 1 : 0
  return `M${CENTER} ${CENTER} L${CENTER} ${CENTER - RADIUS} A${RADIUS} ${RADIUS} 0 ${large} 1 ${x} ${y} Z`
}

/**
 * Render one score icon.
 * @param props - score, deck maximum, and its accessible label.
 */
export function ScorePie({ score, maxTotalScore, label }: ScorePieProps) {
  const filled = score !== null && maxTotalScore !== null && maxTotalScore > 0
  const band: ScoreBand | 'none' = filled ? scoreBand(score, maxTotalScore) : 'none'
  // A zero score draws no sector; the zero ring keeps the red band readable.
  const fraction = filled ? Math.min(1, score / maxTotalScore) : 0
  return (
    <svg
      className={styles.pie}
      width={16}
      height={16}
      viewBox="0 0 16 16"
      role="img"
      aria-label={label}
      data-testid="gd-score-pie"
      data-band={band}
    >
      {filled
        ? (
          <>
            <circle cx={CENTER} cy={CENTER} r={RADIUS} className={styles.pieTrack} />
            {fraction <= 0
              ? (
                <circle
                  cx={CENTER}
                  cy={CENTER}
                  r={RADIUS}
                  className={styles.pieZero}
                  data-band={band}
                  data-testid="gd-score-zero"
                />
              )
              : <path d={sectorPath(fraction)} className={styles.pieFill} data-band={band} />}
          </>
        )
        : (
          <circle
            cx={CENTER}
            cy={CENTER}
            r={HOLLOW_RADIUS}
            className={styles.pieHollow}
            data-testid="gd-score-hollow"
          />
        )}
    </svg>
  )
}
