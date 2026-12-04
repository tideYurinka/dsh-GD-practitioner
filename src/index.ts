/**
 * Host entry of `@local/dsh-gd-practitioner`. Registers the Remote contract and
 * mounts the service that owns Deck browsing, Drill Attempt persistence, and
 * the isolated Coach Agent; the browser half owns all rendering.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-storage-domain'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-typert-registry'
import { ConfigSchema, type Config } from './config'
import { GD_PRACTICE_HOST_CONTRIBUTION } from './host/contribution'
import { createPracticeTool } from './host/practice-tool'
import { GdPracticeService } from './host/service'
import { createDeckSource } from './host/workspace-source'

export { ConfigSchema as Config }
export type { Config as PluginConfig }
export { GdPracticeService }
export { GD_PRACTICE_HOST_CONTRIBUTION }

/** Services the Host face needs: workspace files, storage, agents, tools, and the Remote registry. */
export const inject = ['fs', 'typert', 'storageDomain', 'agents', 'tools']

/**
 * Register the Remote contract, mount the Scenario Drill service, and expose
 * the shared `gd_practice` Agent tool.
 *
 * @param ctx - Host plugin context.
 * @param config - validated plugin configuration.
 */
export function apply(ctx: Context, config: Config): void {
  ctx.effect(
    () => ctx.typert.register(GD_PRACTICE_HOST_CONTRIBUTION),
    'gd-practitioner: remote contract',
  )
  const service = new GdPracticeService(ctx, config, createDeckSource(ctx.fs))
  // Registered before any Coach Agent exists, so `tools.restrict({ allow:
  // ['gd_practice'] })` resolves the name the Coach surface whitelists.
  ctx.tools.register(createPracticeTool(service))
  if (config.speechProviderId !== undefined) {
    // The browser half cannot read its plugin-row config; carry the preference
    // through the one supported page-injection channel.
    ctx.on('webserver/index-inject', (table) => {
      table.push({
        kind: 'global',
        name: '__GD_PRACTITIONER_SPEECH_PROVIDER__',
        value: config.speechProviderId,
      })
    })
  }
}
