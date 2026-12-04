/**
 * Browser entry: register the typed dictionaries, mount the Remote
 * contribution, and contribute the Scenario Drill tab to `conversation.view`.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-gateway/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { ConfigSchema, type Config } from '../config'
import { GD_PRACTICE_CONTRIBUTION } from '../remote'
import { createRemoteApi } from './api'
import { createBrowserAudioCapture } from './audio'
import { en, NS, zh } from './locale'
import { ScenarioDrillView } from './ScenarioDrillView'
import { createRemoteSpeech } from './speech'
import { installStyles } from './styles'

/** Services required to mount the view: the slot registry, locale dictionaries, and Remote carrier. */
export const inject = ['remote', 'slots', 'locale']

/** The tab is session-scoped, so every submission records its outer Session. */
type ScenarioDrillSlotProps = PropsLocale<typeof NS> & { sessionId: string }

/**
 * Register the tab and its data port, and withdraw the Remote contribution on unload.
 *
 * @param ctx - browser plugin context.
 * @param config - optional plugin row config; the browser row may omit it.
 */
export function apply(ctx: Context, config: Config = ConfigSchema.parse({})): void {
  ctx.effect(() => installStyles(), 'gd-practitioner: stylesheet')
  ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'gd-practitioner: dictionaries')
  const t = ctx.locale.bind(NS)
  const injectedProvider = (globalThis as { __GD_PRACTITIONER_SPEECH_PROVIDER__?: unknown })
    .__GD_PRACTITIONER_SPEECH_PROVIDER__
  const preferredSpeechProviderId = typeof injectedProvider === 'string' && injectedProvider !== ''
    ? injectedProvider
    : config.speechProviderId
  const speech = createRemoteSpeech(ctx)
  const audio = createBrowserAudioCapture()

  let mounting: Promise<() => Promise<void>> | undefined
  let disposed = false
  const ensureMounted = (): Promise<() => Promise<void>> => {
    mounting ??= ctx.remote.$mount(GD_PRACTICE_CONTRIBUTION).catch((error: unknown) => {
      mounting = undefined
      throw error
    })
    return mounting
  }
  ctx.effect(() => () => {
    if (disposed) return
    disposed = true
    const pending = mounting
    if (pending !== undefined) void pending.then(dispose => dispose(), () => {})
  }, 'gd-practitioner: remote contribution')

  const api = createRemoteApi(ctx, ensureMounted)
  ctx.slots.inject('conversation.view', () => ctx.slots.register({
    name: 'conversation.view',
    id: 'gd-scenario-drill',
    order: 20,
    locale: NS,
    label: () => t('view.label'),
  }, ({ t: seat, sessionId }: ScenarioDrillSlotProps) => (
    <ScenarioDrillView
      api={api}
      t={seat}
      sessionId={sessionId}
      speech={speech}
      audio={audio}
      preferredSpeechProviderId={preferredSpeechProviderId}
    />
  )))
}
