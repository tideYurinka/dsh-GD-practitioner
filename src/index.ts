/**
 * Host entry of `@local/dsh-gd-practitioner`. Registers the read-only Remote
 * contract and the `gdPractice` service; the browser half owns all rendering.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-typert-registry'
import { ConfigSchema, type Config } from './config'
import { GD_PRACTICE_HOST_CONTRIBUTION } from './host/contribution'
import { GdPracticeService } from './host/service'
import { createDeckSource } from './host/workspace-source'

export { ConfigSchema as Config }
export type { Config as PluginConfig }
export { GdPracticeService }
export { GD_PRACTICE_HOST_CONTRIBUTION }

/** Services the Host face needs: workspace file access and the Remote registry. */
export const inject = ['fs', 'typert']

/**
 * Register the Remote contract and mount the deck-browsing service.
 *
 * @param ctx - Host plugin context.
 * @param config - validated plugin configuration.
 */
export function apply(ctx: Context, config: Config): void {
  ctx.effect(
    () => ctx.typert.register(GD_PRACTICE_HOST_CONTRIBUTION),
    'gd-practitioner: remote contract',
  )
  new GdPracticeService(ctx, config, createDeckSource(ctx.fs))
}
