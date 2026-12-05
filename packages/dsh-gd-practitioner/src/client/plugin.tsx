/**
 * Browser half of the bundle: mounts the `gdPractice` Remote namespace, registers
 * the bilingual `gd` dictionaries, and registers the Scenario Drill entry in the
 * conversation view. It runs inside the module loader's lazy factory, so nothing
 * here executes until DSH enables the plugin.
 */
import { useSyncExternalStore } from 'react'

import en from '../../locale/en.json'
import zh from '../../locale/zh.json'
import { GD_PRACTICE_CONTRIBUTION } from './gd-practice-contribution.js'
import { ScenarioDrillView } from './ScenarioDrillView.js'
import { resolveGdPracticePort, type DrillTranslate } from './remote-port.js'
import { resolveSpeechPort, type SpeechPort } from './speech/speech-port.js'
import { browserAudioPort } from './voice/capture.js'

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
    /** Values the slot framework hands the view; a session slot passes its Session id. */
    inject?: (sessionId: string) => { parentSessionId?: string }
  }, component: (props: { t: DrillTranslate; parentSessionId?: string }) => unknown): () => void
}

interface ClientRemoteService {
  /** Mount this bundle's Remote descriptors; the returned disposer is owned by the caller's fiber. */
  $mount(contribution: typeof GD_PRACTICE_CONTRIBUTION): Promise<() => Promise<void>>
  /** Present once the `gdPractice` namespace is mounted. */
  readonly gdPractice?: unknown
}

/**
 * The speech Remote belongs to another plugin and may mount after this one, so
 * the view subscribes instead of freezing whatever was mounted at registration.
 */
const speechListeners = new Set<() => void>()
let speechPort: SpeechPort | undefined

function subscribeSpeech(listener: () => void): () => void {
  speechListeners.add(listener)
  return () => { speechListeners.delete(listener) }
}

function publishSpeech(next: SpeechPort | undefined): void {
  speechPort = next
  for (const listener of speechListeners) listener()
}

/** Read the currently mounted speech Remote, re-rendering when it changes. */
function useSpeechPort(): SpeechPort | undefined {
  return useSyncExternalStore(subscribeSpeech, () => speechPort)
}

/** The slice of the Client context this plugin touches. */
export interface ClientContext {
  locale: ClientLocale
  slots: ClientSlots
  remote: ClientRemoteService
  inject(deps: string[], callback: (child: ClientContext) => void | (() => void)): unknown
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

  // Voice is optional: DSH's official voice bundle mounts this namespace, and the
  // drill stays registered in pure keyboard mode when it never arrives.
  ctx.inject(['remote.speech'], child => {
    publishSpeech(resolveSpeechPort(child.remote))
    return () => { publishSpeech(undefined) }
  })

  // Declaring the namespace keeps the view registered only while the Host half is mounted.
  ctx.inject(['remote.gdPractice'], child => {
    const port = resolveGdPracticePort(child.remote)

    function ScenarioDrillEntry(props: { t: DrillTranslate; parentSessionId?: string }) {
      const speech = useSpeechPort()
      return (
        <ScenarioDrillView
          t={props.t}
          port={port}
          speech={speech}
          audio={browserAudioPort}
          parentSessionId={props.parentSessionId}
        />
      )
    }

    child.slots.inject('conversation.view', () => child.slots.register({
      name: 'conversation.view',
      id: VIEW_ID,
      order: VIEW_ORDER,
      label: () => t('view.label'),
      locale: LOCALE_NAMESPACE,
      // The session-scoped slot resolves this Session id for attempt provenance.
      inject: (sessionId: string): { parentSessionId?: string } => ({ parentSessionId: sessionId }),
    }, ScenarioDrillEntry))
  })
}
