import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Context } from '@deepseek-ai/cordis'
import { remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { AttemptStore, ATTEMPTS_DOMAIN, ATTEMPTS_TABLE } from '../src/host/attempt-store.js'
import { apply, Config } from '../src/host/index.js'
import { GdPracticeService } from '../src/host/service.js'
import { memoryFacility } from './support/attempt-storage.js'
import { createFixtureWorkspace, type FixtureWorkspace } from './support/fixture-decks.js'
import { recordingTools } from './support/tool-registry.js'
import { testFileSystem } from './support/workspace-fs.js'

let workspace: FixtureWorkspace
let ctx: Context
let service: GdPracticeService

/** Mount the plugin exactly as the Host loader would, over the fixture workspace. */
async function mount(): Promise<void> {
  ctx = new Context()
  ctx.provide('fs', testFileSystem(workspace.base))
  await ctx.plugin(GdPracticeService, {
    decksRoot: 'local-prep',
    defaultWpm: 150,
    store: await AttemptStore.open(memoryFacility()),
    coach: { commentLanguage: 'en' },
  })
  service = ctx.get('gdPractice') as GdPracticeService
}

beforeEach(async () => {
  workspace = await createFixtureWorkspace()
  await mount()
})

afterEach(async () => {
  await ctx.fiber.dispose()
  await workspace.dispose()
})

describe('Scenario Drill host service', () => {
  it('exposes the deck operations as a gdPractice Remote namespace', () => {
    expect(service.typertRemote.namespace).toBe('gdPractice')
    expect(remoteMethods(service).map(marker => marker.method)).toEqual([
      'listDecks',
      'reloadDecks',
      'getScenarioDetail',
      'getDeckOverview',
      'getSourceExcerpt',
      'getPreferences',
      'submitDrillAttempt',
      'retryDrillAttempt',
      'followAttemptStream',
      'listAttempts',
      'deleteDrillAttempt',
      'followStore',
      'getAttemptDetail',
      'sendFollowUp',
      'releaseAttemptHandle',
      'updateAttemptNote',
    ])
  })

  it('relays the row\'s speech provider and default pace to the Client preflight', async () => {
    expect(await service.getPreferences()).toEqual({ speechProviderId: null, defaultWpm: 150 })

    ctx = new Context()
    ctx.provide('fs', testFileSystem(workspace.base))
    await ctx.plugin(GdPracticeService, {
      decksRoot: 'local-prep',
      speechProviderId: 'cloud-whisper',
      defaultWpm: 180,
      store: await AttemptStore.open(memoryFacility()),
      coach: { commentLanguage: 'en' },
    })
    const configured = ctx.get('gdPractice') as GdPracticeService

    expect(await configured.getPreferences()).toEqual({ speechProviderId: 'cloud-whisper', defaultWpm: 180 })
  })

  it('lists the fixture decks with their stages and scenario rows', async () => {
    const catalog = await service.listDecks()

    expect(catalog.decksRoot).toBe(workspace.root)
    expect(catalog.decks).toHaveLength(1)
    expect(catalog.decks[0]?.scenarios.map(scenario => scenario.title)).toEqual([
      'Opening summary on bus fleet turnaround bottlenecks',
      'Challenging an overstated fast-charging efficiency claim',
    ])
    expect(catalog.warnings).toEqual([])
  })

  it('returns one scenario with resolved Speaking Card data, and null for unknown ids', async () => {
    const detail = await service.getScenarioDetail('sample-deck', 'sc-02-challenge-assumption')

    expect(detail?.speakingCards).toHaveLength(2)
    expect(detail?.speakingCards[0]?.sourceRefs.map(ref => ref.tag)).toEqual(['A', 'B', '1'])
    expect(detail?.speakingCards[0]?.includedInA4).toBe(true)
    expect(await service.getScenarioDetail('sample-deck', 'missing')).toBeNull()
    expect(await service.getScenarioDetail('missing-deck', 'sc-01-opening-summary')).toBeNull()
  })

  it('serves the cached scan until the deck is reloaded from disk', async () => {
    expect((await service.listDecks()).decks[0]?.title).toBe(
      'Sample Engineering Discussion Deck (Synthetic Fixture)',
    )

    const deckFile = `${workspace.deckDir}/deck.yaml`
    const original = await readFile(deckFile, 'utf8')
    const edited = original.replace(
      'Sample Engineering Discussion Deck (Synthetic Fixture)',
      'Edited Engineering Discussion Deck',
    )
    await (await import('node:fs/promises')).writeFile(deckFile, edited, 'utf8')

    expect((await service.listDecks()).decks[0]?.title).toBe(
      'Sample Engineering Discussion Deck (Synthetic Fixture)',
    )
    expect((await service.reloadDecks()).decks[0]?.title).toBe('Edited Engineering Discussion Deck')
  })

  it('reports an empty catalog when the configured decks root is absent', async () => {
    ctx = new Context()
    ctx.provide('fs', testFileSystem(workspace.base))
    await ctx.plugin(GdPracticeService, {
      decksRoot: 'local-prep-missing',
      defaultWpm: 150,
      store: await AttemptStore.open(memoryFacility()),
      coach: { commentLanguage: 'en' },
    })
    const absent = ctx.get('gdPractice') as GdPracticeService

    const catalog = await absent.listDecks()
    expect(catalog.decks).toEqual([])
    expect(catalog.warnings).toEqual([])
  })

  it('resolves a relative decks root from the calling Session workspace', async () => {
    const hostBase = await mkdtemp(join(tmpdir(), 'gd-host-cwd-'))
    try {
      ctx = new Context()
      ctx.provide('fs', testFileSystem(hostBase))
      ctx.provide('sessions', {
        get: (id: string) => id === 'outer-session' ? { header: { cwd: workspace.base } } : undefined,
      } as never)
      await ctx.plugin(GdPracticeService, {
        decksRoot: 'local-prep',
        defaultWpm: 150,
        store: await AttemptStore.open(memoryFacility()),
        coach: { commentLanguage: 'en' },
      })
      const scoped = ctx.get('gdPractice') as GdPracticeService

      // Without a Session the Host working directory anchors the relative root,
      // and it holds no decks here.
      const fallback = await scoped.listDecks()
      expect(fallback.decksRoot).toBe(join(hostBase, 'local-prep'))
      expect(fallback.decks).toEqual([])

      const catalog = await scoped.listDecks('outer-session')
      expect(catalog.decksRoot).toBe(workspace.root)
      expect(catalog.decks[0]?.id).toBe('sample-deck')

      // An id this Host holds no live Session for is the same as no Session.
      expect((await scoped.listDecks('missing-session')).decks).toEqual([])
    } finally {
      await rm(hostBase, { recursive: true, force: true })
    }
  })

  it('uses an absolute decks root as written, whatever the Session workspace is', async () => {
    const sessionBase = await mkdtemp(join(tmpdir(), 'gd-session-cwd-'))
    try {
      ctx = new Context()
      ctx.provide('fs', testFileSystem(sessionBase))
      ctx.provide('sessions', { get: () => ({ header: { cwd: sessionBase } }) } as never)
      await ctx.plugin(GdPracticeService, {
        decksRoot: workspace.root,
        defaultWpm: 150,
        store: await AttemptStore.open(memoryFacility()),
        coach: { commentLanguage: 'en' },
      })
      const absolute = ctx.get('gdPractice') as GdPracticeService

      const catalog = await absolute.listDecks('outer-session')
      expect(catalog.decksRoot).toBe(workspace.root)
      expect(catalog.decks[0]?.id).toBe('sample-deck')
    } finally {
      await rm(sessionBase, { recursive: true, force: true })
    }
  })
})

describe('Scenario Drill plugin row', () => {
  it('defaults the deck root, coach route language, and reading pace', () => {
    const config = Config({}) as Config
    expect(config.decksRoot).toBe('local-prep')
    expect(config.coachCommentLanguage).toBe('zh-en')
    expect(config.defaultWpm).toBe(150)
    expect(config.coachModel).toBeUndefined()
    expect(config.speechProviderId).toBeUndefined()
  })

  it('accepts every documented reading pace and rejects any other', () => {
    for (const wpm of [120, 150, 180] as const) expect(Config({ defaultWpm: wpm }).defaultWpm).toBe(wpm)
    expect(() => Config({ defaultWpm: 140 as never })).toThrow()
  })

  it('names the attempts domain and table the storage backends accept', () => {
    // A backend turns the domain name into its unit name and refuses anything
    // outside this alphabet at open time, which the plugin meets on load.
    expect(ATTEMPTS_DOMAIN).toMatch(/^[a-z][a-z0-9_]*$/u)
    expect(ATTEMPTS_TABLE).toMatch(/^[a-z][a-z0-9_]*$/u)
  })

  it('opens the attempt table, recovers stranded attempts, and registers the service and its Agent tool', async () => {
    const calls: Array<{ plugin: unknown; config: unknown }> = []
    const facility = memoryFacility()
    const tools = recordingTools()
    const effects: Array<() => void> = []
    await apply({
      get: (name: string) => name === 'storageDomain' ? facility : undefined,
      plugin: (plugin: unknown, config: unknown) => calls.push({ plugin, config }),
      effect: (effect: () => () => void) => effects.push(effect()),
      tools: tools.service,
    } as never, {
      ...(Config({ decksRoot: 'exam-decks', coachCommentLanguage: 'en' }) as Config),
    })

    expect(facility.opens).toBe(1)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.plugin).toBe(GdPracticeService)
    expect(calls[0]?.config).toMatchObject({
      decksRoot: 'exam-decks',
      defaultWpm: 150,
      coach: { commentLanguage: 'en' },
    })
    // The row ships the Agent tool that calls the very same service.
    expect([...tools.definitions.keys()]).toEqual(['gd_practice'])
    // The plugin row owns the domain handle, so unloading releases it.
    expect(effects).toHaveLength(1)
    effects[0]?.()
  })
})
