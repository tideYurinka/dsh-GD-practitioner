/**
 * Live microphone level for the timer bar. Frames update SVG geometry directly
 * so a 60 Hz waveform never re-renders the drill or perturbs its fixed layout.
 */
import { useEffect, useRef } from 'react'

import styles from './Voice.module.css'

/** Props of the waveform. */
export interface WaveformProps {
  amplitude: () => number
  label: string
}

/** Bars in the level history. */
const BARS = 48
/** Longest bar, in view-box units of the 32-unit-tall strip. */
const MAX_HEIGHT = 14

/**
 * Render the recording waveform.
 * @param props - the live level source and an accessible label.
 */
export function Waveform({ amplitude, label }: WaveformProps) {
  const svg = useRef<SVGSVGElement | null>(null)

  useEffect(() => {
    const element = svg.current
    if (element === null) return
    const bars = [...element.querySelectorAll('line')].reverse()
    const levels = bars.map(() => 0)
    let frame = 0
    let previous = -Infinity
    const draw = (now: number): void => {
      // 20 Hz is enough to read as live audio and costs one pass over the bars.
      if (now - previous >= 50) {
        previous = now
        let level = amplitude()
        for (const [index, bar] of bars.entries()) {
          const carried = levels[index] ?? 0
          levels[index] = level
          level = carried
          const height = 1 + Math.min(1, (levels[index] ?? 0) * 5) * MAX_HEIGHT
          bar.setAttribute('y1', String(16 - height))
          bar.setAttribute('y2', String(16 + height))
        }
      }
      frame = requestAnimationFrame(draw)
    }
    frame = requestAnimationFrame(draw)
    return () => { cancelAnimationFrame(frame) }
  }, [amplitude])

  return (
    <svg
      ref={svg}
      className={styles.waveform}
      data-testid="gd-waveform"
      viewBox="0 0 240 32"
      preserveAspectRatio="none"
      role="img"
      aria-label={label}
    >
      {Array.from({ length: BARS }, (_, index) => (
        <line
          key={index}
          x1={index * 5 + 2.5}
          x2={index * 5 + 2.5}
          y1="15"
          y2="17"
          stroke="currentColor"
          strokeWidth="3"
          strokeLinecap="round"
          opacity={0.25 + index / (BARS * 1.6)}
        />
      ))}
    </svg>
  )
}
