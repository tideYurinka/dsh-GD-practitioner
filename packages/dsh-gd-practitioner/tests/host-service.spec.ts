import { readFile, readdir } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'

import { Context } from '@deepseek-ai/cordis'
import { remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { apply, Config } from '../src/host/index.js'
import type { DshFileSystem } from '../src/host/deck-fs.js'
import { GdPracticeService } from '../src/host/service.js'
import { createFixtureWorkspace, type FixtureWorkspace } from './support/fixture-decks.js'

/** `ctx.fs` stand-in reading the test's real temporary workspace. */
function testFileSystem(base: string): DshFileSystem {
  return {
    async resolve(path: string): Promise<string> {
      return isAbsolute(path) ? path : resolve(base, path)
    },
    processPath(target: string): string {
      return target
    },
    async listDir(target: string) {
      const entries = await readdir(target, { withFileTypes: true })
      return entries.map(entry => ({
        name: entry.name,
        type: entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other',
      }))
    },
    readText: (target: string) => readFile(target, 'utf8'),
  }
}

let workspace: FixtureWorkspace
let ctx: Context
let service: GdPracticeService

/** Mount the plugin exactly as the Host loader would, over the fixture workspace. */
async function mount(): Promise<void> {
  ctx = new Context()
  ctx.provide('fs', testFileSystem(workspace.base))
  await ctx.plugin(GdPracticeService, { decksRoot: 'local-prep' })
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
      'getVoicePreference',
    ])
  })

  it('relays the configured speech provider to the Client voice preflight', async () => {
    expect(await service.getVoicePreference()).toEqual({ providerId: null })

    ctx = new Context()
    ctx.provide('fs', testFileSystem(workspace.base))
    await ctx.plugin(GdPracticeService, { decksRoot: 'local-prep', speechProviderId: 'cloud-whisper' })
    const configured = ctx.get('gdPractice') as GdPracticeService

    expect(await configured.getVoicePreference()).toEqual({ providerId: 'cloud-whisper' })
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
    await ctx.plugin(GdPracticeService, { decksRoot: 'local-prep-missing' })
    const absent = ctx.get('gdPractice') as GdPracticeService

    const catalog = await absent.listDecks()
    expect(catalog.decks).toEqual([])
    expect(catalog.warnings).toEqual([])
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

  it('registers the deck service with the configured root', () => {
    const calls: Array<{ plugin: unknown; config: unknown }> = []
    apply({ plugin: (plugin: unknown, config: unknown) => calls.push({ plugin, config }) } as never, {
      ...(Config({ decksRoot: 'exam-decks' }) as Config),
    })

    expect(calls).toHaveLength(1)
    expect(calls[0]?.plugin).toBe(GdPracticeService)
    expect(calls[0]?.config).toEqual({ decksRoot: 'exam-decks' })
  })
})
