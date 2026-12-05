/**
 * Browser half of the bundle: mounts the `gdPractice` Remote namespace, registers
 * the bilingual `gd` dictionaries, and registers the Scenario Drill entry in the
 * conversation view. It runs inside the module loader's lazy factory, so nothing
 * here executes until DSH enables the plugin.
 */
import en from '../../locale/en.json'
import zh from '../../locale/zh.json'
import { GD_PRACTICE_CONTRIBUTION } from './gd-practice-contribution.js'
import { ScenarioDrillView } from './ScenarioDrillView.js'
import { resolveGdPracticePort, type DrillTranslate } from './remote-port.js'

/** Locale namespace owned by this plugin. */
export const LOCALE_NAMESPACE = 'gd'
/** Slot entry id inside `conversation.view`. */
export const VIEW_ID = 'gd-scenario-drill'
/** Position after the shipped Chat and Trajectory views. */
export const VIEW_ORDER = 20

/** Services this plugin needs before it may register anything. */
export const inject = ['slots', 'locale', 'remote']

interface ClientLocale {
  register(namespace: string, locale: string, dictionary: Record<string, string>): () => void
  bind(namespace: string): DrillTranslate
}

interface ClientSlots {
  inject(owner: string, callback: () => () => void): () => void
  register(options: {
    name: string
    id: string
    order: number
    label: () => string
    locale: string
  }, component: (props: { t: DrillTranslate }) => unknown): () => void
}

interface ClientRemoteService {
  /** Mount this bundle's Remote descriptors; the returned disposer is owned by the caller's fiber. */
  $mount(contribution: typeof GD_PRACTICE_CONTRIBUTION): Promise<() => Promise<void>>
  /** Present once the `gdPractice` namespace is mounted. */
  readonly gdPractice?: unknown
}

/** The slice of the Client context this plugin touches. */
export interface ClientContext {
  locale: ClientLocale
  slots: ClientSlots
  remote: ClientRemoteService
  inject(deps: string[], callback: (child: ClientContext) => void): unknown
  effect(effect: () => () => void, label: string): unknown
}

/**
 * Mount the deck namespace, then register the view against it.
 * @param ctx - Client plugin context.
 */
export async function apply(ctx: ClientContext): Promise<void> {
  const t = ctx.locale.bind(LOCALE_NAMESPACE)

  ctx.effect(() => {
    const disposeEn = ctx.locale.register(LOCALE_NAMESPACE, 'en', en.messages)
    const disposeZh = ctx.locale.register(LOCALE_NAMESPACE, 'zh', zh.messages)
    return () => {
      disposeZh()
      disposeEn()
    }
  }, 'gd-practitioner: locale dictionaries')

  await ctx.remote.$mount(GD_PRACTICE_CONTRIBUTION)

  // Declaring the namespace keeps the view registered only while the Host half is mounted.
  ctx.inject(['remote.gdPractice'], child => {
    const port = resolveGdPracticePort(child.remote)

    function ScenarioDrillEntry(props: { t: DrillTranslate }) {
      return <ScenarioDrillView t={props.t} port={port} />
    }

    child.slots.inject('conversation.view', () => child.slots.register({
      name: 'conversation.view',
      id: VIEW_ID,
      order: VIEW_ORDER,
      label: () => t('view.label'),
      locale: LOCALE_NAMESPACE,
    }, ScenarioDrillEntry))
  })
}
