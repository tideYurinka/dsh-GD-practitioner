/** Drill preferences persisted in the browser, independent of deck data. */

export const REVEAL_WPM_OPTIONS = [120, 150, 180] as const
export type RevealWpm = (typeof REVEAL_WPM_OPTIONS)[number]
export const DEFAULT_REVEAL_WPM: RevealWpm = 150

const STORAGE_KEY = 'gd-practice:reveal-wpm'

export function toRevealWpm(value: string | null | undefined): RevealWpm {
  const numeric = Number(value)
  return REVEAL_WPM_OPTIONS.find(option => option === numeric) ?? DEFAULT_REVEAL_WPM
}

export function readRevealWpm(): RevealWpm {
  try {
    return toRevealWpm(globalThis.localStorage?.getItem(STORAGE_KEY))
  } catch {
    // Storage can be unavailable (private browsing); the default pace still drills.
    return DEFAULT_REVEAL_WPM
  }
}

export function writeRevealWpm(wpm: RevealWpm): void {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, String(wpm))
  } catch {
    // See readRevealWpm: failing to persist must not break the drill.
  }
}
