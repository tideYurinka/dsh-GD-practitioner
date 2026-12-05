// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { createElement, type ReactElement } from 'react'
import { afterEach, describe, expect, it } from 'vitest'

import { GD_PRACTICE_CONTRIBUTION } from '../src/client/gd-practice-contribution.js'
import {
  apply,
  inject,
  LOCALE_NAMESPACE,
  VIEW_ID,
  VIEW_ORDER,
  type ClientContext,
} from '../src/client/plugin.js'
import type { DrillTranslate, GdPracticePort } from '../src/client/remote-port.js'
import { loadDecks } from '../src/host/deck-loader.js'
import en from '../locale/en.json'
import zh from '../locale/zh.json'
import { createFixtureWorkspace, createNodeDeckFs } from './support/fixture-decks.js'
import { createFakeAudio, createFakeSpeech } from './support/voice-ports.js'

const EN: Record<string, string> = en.messages
const ZH: Record<string, string> = zh.messages

/** Client context stand-in recording what the plugin mounts and registers. */
function createClientContext(init: { port?: GdPracticePort } = {}) {
  const dictionaries = new Map<string, Record<string, string>>()
  const effects: Array<{ label: string; dispose: () => void }> = []
  const injections: string[] = []
  const dependencyRequests: string[][] = []
  const registrations: Array<{ options: Record<string, unknown>; component: unknown }> = []
  const mounts: unknown[] = []
  const order: string[] = []
  const state = { active: 'en' as 'en' | 'zh' }

  const remote: {
    gdPractice?: unknown
    speech?: unknown
    $mount(contribution: unknown): Promise<() => Promise<void>>
  } = {
    async $mount(contribution: unknown): Promise<() => Promise<void>> {
      order.push('mount')
      mounts.push(contribution)
      if (init.port !== undefined) remote.gdPractice = init.port
      return async () => { delete remote.gdPractice }
    },
  }

  const ctx = {
    remote,
    locale: {
      register(namespace: string, locale: string, dictionary: Record<string, string>): () => void {
        const key = `${namespace}:${locale}`
        dictionaries.set(key, dictionary)
        return () => { dictionaries.delete(key) }
      },
      bind(namespace: string): DrillTranslate {
        return (key, params) => {
          const dictionary = namespace === LOCALE_NAMESPACE && state.active === 'zh' ? ZH : EN
          return (dictionary[key] ?? key).replace(/\{(\w+)\}/gu, (match, name: string) => String(params?.[name] ?? match))
        }
      },
    },
    slots: {
      inject(owner: string, callback: () => () => void): () => void {
        injections.push(owner)
        return callback()
      },
      register(options: Record<string, unknown>, component: unknown): () => void {
        order.push('register')
        registrations.push({ options, component })
        return () => {}
      },
    },
    inject(deps: string[], callback: (child: ClientContext) => void): void {
      dependencyRequests.push(deps)
      callback(ctx as unknown as ClientContext)
    },
    effect(effect: () => () => void, label: string): void {
      effects.push({ label, dispose: effect() })
    },
  }
  return {
    ctx: ctx as unknown as ClientContext,
    dictionaries,
    effects,
    injections,
    dependencyRequests,
    registrations,
    mounts,
    order,
    state,
    remote,
  }
}

afterEach(cleanup)

describe('Scenario Drill browser plugin', () => {
  it('requires the slot, locale, and remote services', () => {
    expect(inject).toEqual(['slots', 'locale', 'remote'])
  })

  it('registers bilingual gd dictionaries covering every UI key', async () => {
    const { ctx, dictionaries } = createClientContext()
    await apply(ctx)

    expect([...dictionaries.keys()]).toEqual([`${LOCALE_NAMESPACE}:en`, `${LOCALE_NAMESPACE}:zh`])
    expect(Object.keys(dictionaries.get(`${LOCALE_NAMESPACE}:en`) ?? {}).sort())
      .toEqual(Object.keys(dictionaries.get(`${LOCALE_NAMESPACE}:zh`) ?? {}).sort())
    expect(Object.keys(EN).length).toBeGreaterThan(20)
  })

  it('drops both dictionaries when its effect is disposed', async () => {
    const { ctx, dictionaries, effects } = createClientContext()
    await apply(ctx)

    expect(effects.map(entry => entry.label)).toEqual(['gd-practitioner: locale dictionaries'])
    effects[0]?.dispose()
    expect(dictionaries.size).toBe(0)
  })

  it('mounts the gdPractice Remote contribution and waits for its namespace', async () => {
    const { ctx, mounts, dependencyRequests, order } = createClientContext()
    await apply(ctx)

    expect(mounts).toEqual([GD_PRACTICE_CONTRIBUTION])
    expect(dependencyRequests).toEqual([['remote.speech'], ['remote.gdPractice']])
    expect(order[0]).toBe('mount')
  })

  it('describes exactly the Host endpoints, wire names, and argument order', () => {
    expect(GD_PRACTICE_CONTRIBUTION.package).toBe('@local/dsh-gd-practitioner')
    expect(GD_PRACTICE_CONTRIBUTION.descriptors.map(descriptor => [
      descriptor.namespace,
      descriptor.method,
      descriptor.parameters.map(parameter => parameter.wire),
      descriptor.invocation.kind,
      descriptor.mode ?? 'unary',
      descriptor.cancellation?.parameter ?? null,
    ])).toEqual([
      ['gdPractice', 'listDecks', ['sessionId'], 'direct', 'unary', null],
      ['gdPractice', 'reloadDecks', ['sessionId'], 'direct', 'unary', null],
      ['gdPractice', 'getScenarioDetail', ['deckId', 'scenarioId', 'sessionId'], 'direct', 'unary', null],
      ['gdPractice', 'getDeckOverview', ['deckId', 'sessionId'], 'direct', 'unary', null],
      ['gdPractice', 'getSourceExcerpt', ['deckId', 'sourceId', 'sessionId'], 'direct', 'unary', null],
      ['gdPractice', 'getPreferences', [], 'direct', 'unary', null],
      ['gdPractice', 'submitDrillAttempt', ['deckId', 'submission', 'parentSessionId'], 'direct', 'unary', null],
      ['gdPractice', 'retryDrillAttempt', ['attemptId', 'sessionId'], 'direct', 'unary', null],
      ['gdPractice', 'followAttemptStream', ['attemptId'], 'direct', 'stream', 'signal'],
      ['gdPractice', 'listAttempts', ['deckId', 'limit'], 'direct', 'unary', null],
      ['gdPractice', 'deleteDrillAttempt', ['attemptId'], 'direct', 'unary', null],
      ['gdPractice', 'followStore', ['deckId'], 'direct', 'stream', 'signal'],
      ['gdPractice', 'getAttemptDetail', ['attemptId'], 'direct', 'unary', null],
      ['gdPractice', 'sendFollowUp', ['attemptId', 'question'], 'direct', 'stream', 'signal'],
      ['gdPractice', 'releaseAttemptHandle', ['attemptId'], 'direct', 'unary', null],
      ['gdPractice', 'updateAttemptNote', ['attemptId', 'note'], 'direct', 'unary', null],
    ])
    // An optional Host argument is declared omissible on the wire, or the
    // gateway would reject a call that leaves it out.
    const optional = (method: string, wire: string): boolean | undefined =>
      GD_PRACTICE_CONTRIBUTION.descriptors
        .find(descriptor => descriptor.method === method)
        ?.parameters.find(parameter => parameter.wire === wire)?.acceptsUndefined
    expect(optional('submitDrillAttempt', 'parentSessionId')).toBe(true)
    expect(optional('listDecks', 'sessionId')).toBe(true)
    expect(optional('reloadDecks', 'sessionId')).toBe(true)
    expect(optional('getScenarioDetail', 'sessionId')).toBe(true)
    expect(optional('getDeckOverview', 'sessionId')).toBe(true)
    expect(optional('getSourceExcerpt', 'sessionId')).toBe(true)
    expect(optional('retryDrillAttempt', 'sessionId')).toBe(true)
    expect(optional('listAttempts', 'limit')).toBe(true)
    expect(optional('submitDrillAttempt', 'deckId')).toBeUndefined()
  })

  it('hands the registered view the speech Remote once voice is mounted', async () => {
    const workspace = await createFixtureWorkspace()
    try {
      const loaded = await loadDecks(workspace.root, createNodeDeckFs())
      const port: GdPracticePort = {
        listDecks: () => Promise.resolve({ ok: true, value: loaded.catalog }),
        reloadDecks: () => Promise.resolve({ ok: true, value: loaded.catalog }),
        getScenarioDetail: (deckId, scenarioId) => Promise.resolve({
          ok: true,
          value: loaded.decks.get(deckId)?.scenarios.get(scenarioId) ?? null,
        }),
        getPreferences: () => Promise.resolve({ ok: true, value: { speechProviderId: null, defaultWpm: 150 } }),
        submitDrillAttempt: () => Promise.reject(new Error('this test never submits')),
        retryDrillAttempt: () => Promise.reject(new Error('this test never retries')),
        followAttemptStream: () => (async function* empty() { /* no review in this test */ })(),
        listAttempts: () => Promise.resolve({ ok: true, value: [] }),
        deleteDrillAttempt: () => Promise.resolve({ ok: true, value: false }),
        followStore: () => (async function* empty() { /* no history stream in this test */ })(),
        getAttemptDetail: () => Promise.resolve({ ok: true, value: null }),
        sendFollowUp: () => (async function* empty() { /* no follow-up in this test */ })(),
        releaseAttemptHandle: () => Promise.resolve({ ok: true, value: undefined }),
        updateAttemptNote: () => Promise.reject(new Error('this test never notes')),
      }
      const { ctx, registrations, remote } = createClientContext({ port })
      remote.speech = createFakeSpeech().port
      await apply(ctx)
      expect(registrations).toHaveLength(1)

      const component = registrations[0]?.component as (props: { t: DrillTranslate }) => ReactElement
      render(createElement(component, { t: ctx.locale.bind(LOCALE_NAMESPACE) }))

      await screen.findByTestId('gd-voice-status')
      // The readiness snapshot proves the injected namespace reached the view.
      expect(await screen.findByRole('combobox', { name: 'Speech provider' })).toBeDefined()
    } finally {
      await workspace.dispose()
    }
  })

  it('registers one conversation view entry after the shipped tabs, once mounted', async () => {
    const { ctx, injections, registrations, order } = createClientContext()
    await apply(ctx)

    expect(order).toEqual(['mount', 'register'])
    expect(injections).toEqual(['conversation.view'])
    expect(registrations).toHaveLength(1)
    expect(registrations[0]?.options).toMatchObject({
      name: 'conversation.view',
      id: VIEW_ID,
      order: VIEW_ORDER,
      locale: LOCALE_NAMESPACE,
    })
    // The session-scoped slot hands the view its host Session id for provenance.
    const inject = registrations[0]?.options['inject'] as (sessionId: string) => { parentSessionId?: string }
    expect(inject('outer-session')).toEqual({ parentSessionId: 'outer-session' })
    expect(VIEW_ID).toBe('gd-scenario-drill')
    expect(VIEW_ORDER).toBeGreaterThan(0)
  })

  it('re-reads its tab label per projection so it follows the active locale', async () => {
    const { ctx, registrations, state } = createClientContext()
    await apply(ctx)
    const label = registrations[0]?.options['label'] as () => string

    expect(label()).toBe('Scenario Drill')
    state.active = 'zh'
    expect(label()).toBe('情景演练')
  })

  it('renders the deck browser through the namespace it mounted', async () => {
    const workspace = await createFixtureWorkspace()
    try {
      const loaded = await loadDecks(workspace.root, createNodeDeckFs())
      const port: GdPracticePort = {
        listDecks: () => Promise.resolve({ ok: true, value: loaded.catalog }),
        reloadDecks: () => Promise.resolve({ ok: true, value: loaded.catalog }),
        getScenarioDetail: (deckId, scenarioId) => Promise.resolve({
          ok: true,
          value: loaded.decks.get(deckId)?.scenarios.get(scenarioId) ?? null,
        }),
        getPreferences: () => Promise.resolve({ ok: true, value: { speechProviderId: null, defaultWpm: 150 } }),
        submitDrillAttempt: () => Promise.reject(new Error('this test never submits')),
        retryDrillAttempt: () => Promise.reject(new Error('this test never retries')),
        followAttemptStream: () => (async function* empty() { /* no review in this test */ })(),
        listAttempts: () => Promise.resolve({ ok: true, value: [] }),
        deleteDrillAttempt: () => Promise.resolve({ ok: true, value: false }),
        followStore: () => (async function* empty() { /* no history stream in this test */ })(),
        getAttemptDetail: () => Promise.resolve({ ok: true, value: null }),
        sendFollowUp: () => (async function* empty() { /* no follow-up in this test */ })(),
        releaseAttemptHandle: () => Promise.resolve({ ok: true, value: undefined }),
        updateAttemptNote: () => Promise.reject(new Error('this test never notes')),
      }
      const { ctx, registrations } = createClientContext({ port })
      await apply(ctx)

      const component = registrations[0]?.component as (props: { t: DrillTranslate }) => ReactElement
      const t = ctx.locale.bind(LOCALE_NAMESPACE)
      render(createElement(component, { t }))

      expect(await screen.findByTestId('gd-detail')).toBeDefined()
      expect((screen.getByRole('combobox', { name: 'Scenario deck' }) as HTMLSelectElement).value).toBe('sample-deck')
    } finally {
      await workspace.dispose()
    }
  })
})
