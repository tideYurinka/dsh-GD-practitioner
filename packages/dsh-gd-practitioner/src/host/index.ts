/**
 * Host half of the `@local/dsh-gd-practitioner` bundle: one plugin row carrying
 * the Scenario Drill configuration, its durable attempt table, the service the
 * view calls, and the Agent tool that calls the same service.
 */
import z from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'

import { AttemptStore, type DomainFacilityLike } from './attempt-store.js'
import type { CoachCommentLanguage, CoachModelConfig } from './coach-config.js'
import { GdPracticeService } from './service.js'
import { registerGdPracticeTool } from './tool.js'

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

/** Loading decks and driving a Coach Session need these Host services. */
export const inject = ['fs', 'storageDomain', 'agents', 'tools']

/**
 * Open the attempt table, recover attempts stranded by a restart, register the
 * Scenario Drill service, and register the Agent tool that calls it.
 * @param ctx - plugin context carrying `ctx.fs`, `ctx.storageDomain`, `ctx.agents`, and `ctx.tools`.
 * @param config - validated row configuration.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const store = await AttemptStore.open(ctx.get('storageDomain') as DomainFacilityLike)
  // The caller owns the domain handle, so a plugin reload can open it again.
  ctx.effect(() => async () => { await store.close() }, 'gd-practitioner: attempts domain')
  await store.recoverInterrupted()
  await ctx.plugin(GdPracticeService, {
    decksRoot: config.decksRoot,
    speechProviderId: config.speechProviderId,
    defaultWpm: config.defaultWpm,
    store,
    coach: {
      ...config.coachModel === undefined ? {} : { model: config.coachModel },
      commentLanguage: config.coachCommentLanguage,
    },
  })
  registerGdPracticeTool(ctx)
}

export { AttemptStore, GdPracticeService }
