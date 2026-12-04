/** Read-only plugin settings the browser face reads through `@Remote`. */
import { z } from 'zod'

/** Latest-turn reveal paces the drill offers. */
export const REVEAL_WPM_OPTIONS = [120, 150, 180] as const

/** One supported reveal pace. */
export const RevealWpmSchema = z.union([z.literal(120), z.literal(150), z.literal(180)])

/** Settings a plugin row owns but only the browser applies. */
export const DrillPreferencesSchema = z.strictObject({
  /** Speech provider the row prefers; absent means DSH's own selection is used. */
  speechProviderId: z.string().min(1).optional(),
  /** Reveal pace for a browser that has not stored its own choice yet. */
  defaultWpm: RevealWpmSchema,
})

export type RevealWpm = z.infer<typeof RevealWpmSchema>
export type DrillPreferences = z.infer<typeof DrillPreferencesSchema>
