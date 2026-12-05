/**
 * Host half of the `@local/dsh-gd-practitioner` bundle: one plugin row carrying
 * the Scenario Drill configuration, and the read-only deck service the view
 * calls.
 */
import z from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'

import { GdPracticeService } from './service.js'

/** Explicit model route for the Coach Agent; omitted, it inherits the host session route. */
export interface CoachModelConfig {
  provider: string
  model: string
  reasoningEffort?: string
  maxTokens?: number
}

/** Language of Coach Agent commentary. */
export type CoachCommentLanguage = 'zh-en' | 'en'

/** Selectable Speaking Card reveal pace in words per minute. */
export type DefaultWpm = 120 | 150 | 180

/** Plugin row configuration. */
export interface Config {
  /** Decks root holding `<deck-id>/deck.yaml`; relative to the Host working directory or absolute. */
  decksRoot: string
  /** Coach Agent model route; omitted, the Coach inherits the host session's route. */
  coachModel?: CoachModelConfig
  /** Language used for Coach Agent commentary. */
  coachCommentLanguage: CoachCommentLanguage
  /** Speech provider id used for Push-to-Talk; omitted, the user's selected provider applies. */
  speechProviderId?: string
  /** Default Speaking Card reveal pace. */
  defaultWpm: DefaultWpm
}

/** Validated plugin row configuration. */
export const Config = z.object({
  decksRoot: z.string().default('local-prep').description('Decks root holding <deck-id>/deck.yaml.'),
  coachModel: z.union([
    z.object({
      provider: z.string().required(),
      model: z.string().required(),
      reasoningEffort: z.string(),
      maxTokens: z.natural().min(1),
    }),
    z.const(undefined),
  ]).description('Coach Agent model route; omit to inherit the host session route.'),
  coachCommentLanguage: z.union(['zh-en', 'en'] as const).default('zh-en')
    .description('Language of Coach Agent commentary.'),
  speechProviderId: z.union([z.string().min(1), z.const(undefined)])
    .description('Speech provider used for Push-to-Talk.'),
  defaultWpm: z.union([120, 150, 180] as const).default(150)
    .description('Default Speaking Card reveal pace in words per minute.'),
})

/** Deck loading needs the workspace filesystem; without it this plugin stays inactive. */
export const inject = ['fs']

/**
 * Register the Scenario Drill service for one plugin row.
 * @param ctx - plugin context carrying `ctx.fs`.
 * @param config - validated row configuration.
 */
export function apply(ctx: Context, config: Config): void {
  ctx.plugin(GdPracticeService, {
    decksRoot: config.decksRoot,
    speechProviderId: config.speechProviderId,
  })
}

export { GdPracticeService }
