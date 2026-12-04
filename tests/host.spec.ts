/**
 * Host seam: the real `GdPracticeService` mounted on a Cordis context with the
 * local filesystem backend, real YAML, and real Zod validation.
 */
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import type { IndexInjection } from '@deepseek-ai/dsh-host-webserver'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { TypertRegistry } from '@deepseek-ai/dsh-typert-registry'
import { remoteErrorOf, remoteMethods, type TypertClientRemote } from '@deepseek-ai/dsh-typert-protocol'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ConfigSchema, type Config } from '../src/config'
import { DeckListSchema, DeckOverviewSchema, ScenarioDetailSchema, SourceExcerptSchema, type SourceExcerpt } from '../src/deck/view'
import { apply, GD_PRACTICE_HOST_CONTRIBUTION } from '../src/index'
import { GD_PRACTICE_NAMESPACE, GD_PRACTICE_REMOTE } from '../src/remote'
import { createWorkspace, type TestWorkspace } from './helpers/workspace'

const signal = new AbortController().signal

async function mount(
  ctx: Context,
  root: string,
  decksRoot: string,
  overrides: Partial<Config> = {},
): Promise<void> {
  new LocalFileSystem(ctx, { cwd: root, diffBasisMaxBytes: 10 * 1024 * 1024 })
  new TypertRegistry(ctx)
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root: join(root, '.storage') })
  await ctx.plugin(StorageDomain, { backend: 'json' })
  await ctx.plugin(AgentRegistry)
  // The Host face registers the shared `gd_practice` tool; browsing does not
  // depend on the registry, so this seam only needs the two methods it calls.
  ctx.provide('tools', {
    register: () => () => {},
    restrict: () => () => {},
  } as never)
  apply(ctx, ConfigSchema.parse({ decksRoot, ...overrides }))
  await ctx.gdPractice.ready
}

describe('Host deck browsing seam', () => {
  let workspace: TestWorkspace | undefined

  afterEach(async () => {
    await workspace?.cleanup()
    workspace = undefined
  })

  it('loads the synthetic sample deck without format conversion', async () => {
    workspace = await createWorkspace()
    const ctx = new Context()
    await mount(ctx, workspace.root, workspace.decksRoot)

    const list = await ctx.gdPractice.listDecks(signal)
    expect(DeckListSchema.safeParse(list).success).toBe(true)
    expect(list.warnings).toEqual([])
    expect(list.decks).toHaveLength(1)
    expect(list.decks[0]).toMatchObject({
      id: 'sample-deck',
      cardLanguage: 'en',
      scenarioCount: 2,
      maxTotalScore: 15,
    })

    const overview = await ctx.gdPractice.getDeckOverview('sample-deck', signal)
    expect(DeckOverviewSchema.safeParse(overview).success).toBe(true)
    expect(overview.deck.maxTotalScore).toBe(15)
    expect(overview.stages.map(stage => stage.id)).toEqual(['stage1', 'stage2'])
    expect(overview.scenarios.map(scenario => scenario.id)).toEqual([
      'sc-01-opening-summary',
      'sc-02-challenge-assumption',
    ])
    expect(overview.warnings).toEqual([])

    const first = await ctx.gdPractice.getScenarioDetail('sample-deck', 'sc-01-opening-summary', signal)
    expect(ScenarioDetailSchema.safeParse(first).success).toBe(true)
    expect(first.stageLabel).toBe('Stage 1: Critical Text Evaluation')
    expect(first.background).toContain('Stage 1 has just begun.')
    expect(first.priorTurns).toEqual([])
    expect(first.latestTurn).toEqual({
      speaker: 'Host / Prompt',
      text: expect.stringContaining('main operational trade-off'),
    })
    expect(first.a4Title).toBe('Sample Transit Electrification Discussion Outline')
    expect(first.speakingCards).toHaveLength(2)

    const frame = first.speakingCards[0]
    expect(frame).toBeDefined()
    expect(Object.keys(frame ?? {}).sort()).toEqual([
      'a4Included', 'examOutline', 'id', 'moveType', 'practiceScript', 'sourceRefs', 'sources', 'whenToUse',
    ])
    expect(frame?.moveType).toBe('open_summary')
    expect(frame?.whenToUse).toBe('@ Stage 1 start -> [+] Frame core trade-off & invite peer metric')
    expect(frame?.sources.map(source => source.tag)).toEqual(['M', 'A'])
    expect(frame?.examOutline).toEqual([
      '[M] Core tension: bus turnaround speed vs depot grid upgrades',
      '[A] Modular swap option: off-peak pack charging + lower transformer load',
      '=> Ask: priority metric (uptime vs grid cost)?',
    ])
    expect(frame?.practiceScript.estimatedSeconds).toBe(38)
    expect(frame?.a4Included).toBe(true)
    expect(first.speakingCards[1]?.a4Included).toBe(false)

    const second = await ctx.gdPractice.getScenarioDetail('sample-deck', 'sc-02-challenge-assumption', signal)
    expect(second.priorTurns).toEqual([
      { speaker: 'Peer A', text: 'Suburban routes have longer layovers, so maybe charging speed matters less there.' },
    ])
    expect(second.latestTurn.speaker).toBe('Peer B')
    const tags = new Set(second.speakingCards.flatMap(card => card.sources.map(source => source.tag)))
    expect(tags).toEqual(new Set(['M', 'A', 'B', '1']))
    expect(second.speakingCards.every(card => card.a4Included)).toBe(true)
    expect(second.speakingCards[0]?.examOutline[1]).toContain('[A] + [1]')
    expect(second.speakingCards[0]?.practiceScript.text.startsWith('That is a fair point')).toBe(true)
  })

  it('isolates broken and CJK cards into warnings while valid cards stay browsable', async () => {
    workspace = await createWorkspace()
    const scenarioDir = join(workspace.root, 'decks/sample-deck/scenarios')
    await writeFile(join(scenarioDir, 'sc-broken.yaml'), 'id: [unclosed\ntitle: broken\n')
    await writeFile(join(scenarioDir, 'sc-invalid.yaml'), 'id: sc-invalid\norder: 3\ntitle: Missing fields\n')
    await writeFile(join(scenarioDir, 'sc-cjk.yaml'), [
      'id: sc-cjk',
      'order: 4',
      'title: 中文标题',
      'stage: stage1',
      'sourcePerspective: core',
      'likelihood: 3',
      'background: Background text.',
      'latestTurn:',
      '  speaker: Peer A',
      '  text: Turn text.',
      'speakingCards:',
      '  - id: sc-cjk-card',
      '    moveType: open_summary',
      '    whenToUse: "@ start -> [+] Frame it"',
      '    sourceRefs:',
      '      - main-text',
      '    examOutline:',
      '      - "[M] Bullet"',
      '    practiceScript:',
      '      text: Spoken text.',
      '      estimatedSeconds: 30',
      '',
    ].join('\n'))

    const ctx = new Context()
    await mount(ctx, workspace.root, workspace.decksRoot)

    const list = await ctx.gdPractice.listDecks(signal)
    expect(list.decks[0]?.scenarioCount).toBe(2)

    const overview = await ctx.gdPractice.getDeckOverview('sample-deck', signal)
    expect(overview.scenarios.map(scenario => scenario.id)).toEqual([
      'sc-01-opening-summary',
      'sc-02-challenge-assumption',
    ])
    expect(overview.warnings.map(warning => warning.code).sort()).toEqual(['language', 'schema', 'yaml'])
    expect(overview.warnings.find(warning => warning.code === 'language')).toMatchObject({
      source: 'scenario',
      scenarioId: 'sc-cjk',
      file: 'sample-deck/scenarios/sc-cjk.yaml',
    })
    expect(overview.warnings.every(warning => warning.deckId === 'sample-deck')).toBe(true)
  })

  it('degrades a missing A4 manifest to an empty badge set', async () => {
    workspace = await createWorkspace()
    await rm(join(workspace.root, 'decks/sample-deck/a4-sheet.yaml'))
    const ctx = new Context()
    await mount(ctx, workspace.root, workspace.decksRoot)

    const detail = await ctx.gdPractice.getScenarioDetail('sample-deck', 'sc-02-challenge-assumption', signal)
    expect(detail.a4Title).toBeUndefined()
    expect(detail.speakingCards.every(card => card.a4Included === false)).toBe(true)
    expect((await ctx.gdPractice.getDeckOverview('sample-deck', signal)).warnings).toEqual([])
  })

  it('ignores an A4 manifest owned by another deck', async () => {
    workspace = await createWorkspace()
    const a4File = join(workspace.root, 'decks/sample-deck/a4-sheet.yaml')
    await writeFile(a4File, (await readFile(a4File, 'utf8')).replace('deckId: sample-deck', 'deckId: other-deck'))
    const ctx = new Context()
    await mount(ctx, workspace.root, workspace.decksRoot)

    const overview = await ctx.gdPractice.getDeckOverview('sample-deck', signal)
    const warning = overview.warnings.find(candidate => candidate.source === 'a4')
    expect(warning).toMatchObject({ code: 'schema', deckId: 'sample-deck' })
    expect(warning?.message).toContain('other-deck')
    const detail = await ctx.gdPractice.getScenarioDetail('sample-deck', 'sc-02-challenge-assumption', signal)
    expect(detail.a4Title).toBeUndefined()
    expect(detail.speakingCards.every(card => card.a4Included === false)).toBe(true)
  })

  it('reloads edited deck files and keeps the previous scan cached until then', async () => {
    workspace = await createWorkspace()
    const ctx = new Context()
    await mount(ctx, workspace.root, workspace.decksRoot)

    expect((await ctx.gdPractice.getDeckOverview('sample-deck', signal)).scenarios[0]?.title)
      .toBe('Opening summary on bus fleet turnaround bottlenecks')

    const deckFile = join(workspace.root, 'decks/sample-deck/scenarios/sc-01-opening-summary.yaml')
    const original = await readFile(deckFile, 'utf8')
    await writeFile(deckFile, original.replace(
      'Opening summary on bus fleet turnaround bottlenecks',
      'Opening framing after reload',
    ))

    expect((await ctx.gdPractice.getDeckOverview('sample-deck', signal)).scenarios[0]?.title)
      .toBe('Opening summary on bus fleet turnaround bottlenecks')

    await ctx.gdPractice.reloadDecks(signal)
    expect((await ctx.gdPractice.getDeckOverview('sample-deck', signal)).scenarios[0]?.title)
      .toBe('Opening framing after reload')
  })

  it('reports unknown decks and scenarios as structured Remote failures', async () => {
    workspace = await createWorkspace()
    const ctx = new Context()
    await mount(ctx, workspace.root, workspace.decksRoot)

    const deckFailure = await ctx.gdPractice.getDeckOverview('missing-deck', signal).catch((error: unknown) => error)
    expect(remoteErrorOf(deckFailure)).toMatchObject({
      code: 'gd-practice/deck-not-found',
      details: { deckId: 'missing-deck' },
    })

    const scenarioFailure = await ctx.gdPractice
      .getScenarioDetail('sample-deck', 'missing-scenario', signal)
      .catch((error: unknown) => error)
    expect(remoteErrorOf(scenarioFailure)).toMatchObject({
      code: 'gd-practice/scenario-not-found',
      details: { deckId: 'sample-deck', scenarioId: 'missing-scenario' },
    })
  })

  it('registers a strict descriptor for every decorated Remote method', async () => {
    workspace = await createWorkspace()
    const ctx = new Context()
    await mount(ctx, workspace.root, workspace.decksRoot)

    const decorated = remoteMethods(ctx.gdPractice)
      .map(method => `${GD_PRACTICE_NAMESPACE}/${method.exportName ?? method.method}`)
      .sort()
    const descriptors = GD_PRACTICE_REMOTE.descriptors
      .map(descriptor => `${descriptor.namespace}/${descriptor.method}`)
      .sort()

    expect(decorated).toEqual(descriptors)
    expect(descriptors).toEqual([
      'gdPractice/deleteDrillAttempt',
      'gdPractice/followAttemptStream',
      'gdPractice/followStore',
      'gdPractice/getAttemptDetail',
      'gdPractice/getDeckOverview',
      'gdPractice/getPreferences',
      'gdPractice/getScenarioDetail',
      'gdPractice/getSourceExcerpt',
      'gdPractice/listAttempts',
      'gdPractice/listDecks',
      'gdPractice/releaseAttemptHandle',
      'gdPractice/reloadDecks',
      'gdPractice/retryDrillAttempt',
      'gdPractice/sendFollowUp',
      'gdPractice/submitDrillAttempt',
      'gdPractice/updateAttemptNote',
    ])
    expect(GD_PRACTICE_HOST_CONTRIBUTION.invocations).toHaveLength(16)
    expect(GD_PRACTICE_REMOTE.descriptors.find(descriptor => descriptor.method === 'followAttemptStream'))
      .toMatchObject({ mode: 'stream' })
    expect(GD_PRACTICE_REMOTE.descriptors.find(descriptor => descriptor.method === 'followStore'))
      .toMatchObject({ mode: 'stream' })
    expect(ctx.typert.local.get('gdPractice/listDecks')).toBeDefined()
    expect(ctx.typert.getPackage('@local/dsh-gd-practitioner', 'host')).toBeDefined()
    expect(GD_PRACTICE_REMOTE.descriptors.every(descriptor => descriptor.invocation.kind === 'direct')).toBe(true)

    const overviewMethod = GD_PRACTICE_REMOTE.methods['gdPractice/getDeckOverview']
    if (overviewMethod === undefined) throw new Error('missing getDeckOverview descriptor')
    expect(() => overviewMethod.input().create().parse({ deckId: 'sample-deck' })).not.toThrow()
    expect(() => overviewMethod.input({ strict: true }).create().parse({ deckId: 'sample-deck', extra: true })).toThrow()

    const client = {
      gdPractice: {
        getDeckOverview: async (deckId: string, callSignal?: AbortSignal) => ({
          ok: true as const,
          value: await ctx.gdPractice.getDeckOverview(deckId, callSignal ?? signal),
        }),
        getSourceExcerpt: async (deckId: string, sourceId: string, callSignal?: AbortSignal) => ({
          ok: true as const,
          value: await ctx.gdPractice.getSourceExcerpt(deckId, sourceId, callSignal ?? signal),
        }),
      },
    } as unknown as TypertClientRemote
    await expect(overviewMethod.invoke(client, { deckId: 'sample-deck' }, signal))
      .resolves.toMatchObject({ ok: true, value: { deck: { id: 'sample-deck' } } })

    const excerptMethod = GD_PRACTICE_REMOTE.methods['gdPractice/getSourceExcerpt']
    if (excerptMethod === undefined) throw new Error('missing getSourceExcerpt descriptor')
    const excerpt = (await excerptMethod.invoke(
      client,
      { deckId: 'sample-deck', sourceId: 'main-text' },
      signal,
    )) as unknown as { ok: true; value: SourceExcerpt } | { ok: false; error: { message: string } }
    if (!excerpt.ok) throw new Error(`the excerpt Remote call failed: ${excerpt.error.message}`)
    expect(SourceExcerptSchema.safeParse(excerpt.value).success).toBe(true)
    expect(excerpt.value).toMatchObject({ source: { tag: 'M' }, truncated: false })
  })

  it('serves the browser preferences through the same Remote contract and no page global', async () => {
    workspace = await createWorkspace()
    const ctx = new Context()
    await mount(ctx, workspace.root, workspace.decksRoot, { speechProviderId: 'sensevoice', defaultWpm: 180 })

    expect(await ctx.gdPractice.getPreferences(signal)).toEqual({
      speechProviderId: 'sensevoice',
      defaultWpm: 180,
    })
    // The browser half reads these settings through Remote; the page carries
    // no plugin-owned global.
    const table: IndexInjection[] = []
    ctx.emit('webserver/index-inject', table)
    expect(table).toEqual([])
  })

  it('omits an unset speech provider preference from the served settings', async () => {
    workspace = await createWorkspace()
    const ctx = new Context()
    await mount(ctx, workspace.root, workspace.decksRoot)

    expect(await ctx.gdPractice.getPreferences(signal)).toEqual({ defaultWpm: 150 })
  })

  it('validates configuration defaults and rejects unsupported values', () => {
    expect(ConfigSchema.parse({})).toEqual({
      decksRoot: 'local-prep',
      coachCommentLanguage: 'zh-en',
      defaultWpm: 150,
    })
    expect(() => ConfigSchema.parse({ defaultWpm: 140 })).toThrow()
    expect(() => ConfigSchema.parse({ decksRoot: '' })).toThrow()
  })
})
