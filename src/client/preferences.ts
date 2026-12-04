/** Drill preferences persisted in the browser, independent of deck data. */
import { REVEAL_WPM_OPTIONS, type RevealWpm } from '../settings'

export { REVEAL_WPM_OPTIONS, type RevealWpm }

export const DEFAULT_REVEAL_WPM: RevealWpm = 150

const STORAGE_KEY = 'gd-practice:reveal-wpm'

export function toRevealWpm(value: string | null | undefined): RevealWpm {
  const numeric = Number(value)
  return REVEAL_WPM_OPTIONS.find(option => option === numeric) ?? DEFAULT_REVEAL_WPM
}

/** The pace this browser chose, or undefined when it never chose one. */
export function readStoredRevealWpm(): RevealWpm | undefined {
  try {
    const stored = globalThis.localStorage?.getItem(STORAGE_KEY)
    return stored === null || stored === undefined ? undefined : toRevealWpm(stored)
  } catch {
    // Storage can be unavailable (private browsing); the Host default still drills.
    return undefined
  }
}

export function readRevealWpm(): RevealWpm {
  return readStoredRevealWpm() ?? DEFAULT_REVEAL_WPM
}

export function writeRevealWpm(wpm: RevealWpm): void {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, String(wpm))
  } catch {
    // See readRevealWpm: failing to persist must not break the drill.
  }
}
