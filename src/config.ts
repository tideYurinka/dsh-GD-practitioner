/** Plugin configuration declared in the Cordis patch and validated on activation. */
import { z } from 'zod'
import { RevealWpmSchema } from './settings'

export const ConfigSchema = z.strictObject({
  /** Directory holding one child directory per Scenario Deck, relative to the workspace filesystem. */
  decksRoot: z.string().min(1).default('local-prep'),
  /** Model route for the per-attempt Coach Agent; the host session model is inherited when absent. */
  coachModel: z
    .strictObject({
      provider: z.string().min(1),
      model: z.string().min(1),
      reasoningEffort: z.string().min(1).optional(),
      maxTokens: z.number().int().min(1).optional(),
    })
    .optional(),
  /** Language policy for Coach Agent comments. */
  coachCommentLanguage: z.enum(['zh-en', 'en']).default('zh-en'),
  /** Speech provider preferred for voice attempts; the DSH default is used when absent. */
  speechProviderId: z.string().min(1).optional(),
  /** Latest-turn reveal pace in words per minute. */
  defaultWpm: RevealWpmSchema.default(150),
})

export type Config = z.infer<typeof ConfigSchema>
