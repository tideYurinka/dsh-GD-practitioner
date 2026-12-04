/**
 * Build-artifact contract: manifest metadata, patch contents, icon limits, and
 * the two runtime entrypoints (Host ESM and the browser lazy factory).
 */
import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import * as jsxRuntime from 'react/jsx-runtime'
import * as React from 'react'
import * as zod from 'zod'
import { load } from 'js-yaml'
import { describe, expect, it } from 'vitest'
import { ConfigSchema } from '../src/config'
import { REPO_ROOT } from './helpers/workspace'

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, 'utf8')) as T
}

/** Modules the browser loader always provides; only dependencies beyond these need a manifest entry. */
const CLIENT_BASELINE = new Set([
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  'zod',
])

function clientRequires(source: string): Set<string> {
  return new Set([...source.matchAll(/\brequire\((['"])([^'"]+)\1\)/g)].map(match => match[2]!))
}

function nonBaseline(specifiers: Iterable<string>): Set<string> {
  return new Set([...specifiers].filter(specifier => !CLIENT_BASELINE.has(specifier)))
}

describe('bundle manifest and display resources', () => {
  it('declares a locale-aware, single-row DSH bundle', async () => {
    const manifest = await readJson<{
      name: string
      exports: Record<string, unknown>
      files: string[]
      dsh: { bundle: { patch: string }; client: { platform: string; inject?: string[] } }
    }>(join(REPO_ROOT, 'package.json'))

    expect(manifest.name).toBe('@local/dsh-gd-practitioner')
    expect(manifest.exports).toMatchObject({
      '.': './dist/index.js',
      './client': './dist/client.js',
      './icon': './icon.svg',
    })
    expect(manifest.exports['./locale/*.json']).toBe('./locale/*.json')
    expect(manifest.dsh.client.platform).toBe('web')
    const clientSource = await readFile(join(REPO_ROOT, 'dist/client.js'), 'utf8')
    expect(nonBaseline(manifest.dsh.client.inject ?? [])).toEqual(nonBaseline(clientRequires(clientSource)))
    expect(manifest.files).toEqual(expect.arrayContaining(['dist/index.js', 'dist/client.js', 'cordis.patch.yml', 'icon.svg']))
  })

  it('registers exactly one plugin row with validated Config', async () => {
    const patch = load(await readFile(join(REPO_ROOT, 'cordis.patch.yml'), 'utf8')) as Array<{
      insert: Array<{ id: string; name: string; config?: Record<string, unknown> }>
    }>

    expect(patch).toHaveLength(1)
    expect(patch[0]?.insert).toHaveLength(1)
    const row = patch[0]?.insert[0]
    expect(row?.id).toBe('gd-scenario-drill')
    expect(row?.name).toBe('@local/dsh-gd-practitioner')
    expect(row?.config).toEqual({
      decksRoot: 'local-prep',
      coachCommentLanguage: 'zh-en',
      defaultWpm: 150,
    })
    expect(ConfigSchema.parse(row?.config)).toEqual(row?.config)
  })

  it('ships localized metadata and an original SVG icon within the size limit', async () => {
    for (const locale of ['en', 'zh']) {
      const dictionary = await readJson<{ meta: { title: string; description: string } }>(
        join(REPO_ROOT, 'locale', `${locale}.json`),
      )
      expect(dictionary.meta.title.length).toBeGreaterThan(0)
      expect(dictionary.meta.description.length).toBeGreaterThan(0)
    }
    const en = await readJson<{ meta: { title: string } }>(join(REPO_ROOT, 'locale/en.json'))
    const zh = await readJson<{ meta: { title: string } }>(join(REPO_ROOT, 'locale/zh.json'))
    expect(en.meta.title).not.toBe(zh.meta.title)

    const iconPath = join(REPO_ROOT, 'icon.svg')
    const iconStat = await stat(iconPath)
    expect(iconStat.size).toBeLessThanOrEqual(256 * 1024)
    expect((await readFile(iconPath, 'utf8')).trimStart().startsWith('<svg')).toBe(true)
  })
})

describe('runtime entrypoints', () => {
  it('emits an importable Host entry that only externalizes DSH and declared dependencies', async () => {
    const hostSource = await readFile(join(REPO_ROOT, 'dist/index.js'), 'utf8')
    const imports = [...hostSource.matchAll(/^import\s[^;]*?from\s*'([^']+)'/gm)].map(match => match[1])
    for (const specifier of imports) {
      expect(specifier === '@deepseek-ai/cordis'
        || specifier === 'js-yaml'
        || specifier === 'zod'
        || specifier?.startsWith('@deepseek-ai/dsh-')).toBe(true)
    }
    expect(hostSource).not.toContain('@deepseek-ai/dsh-client-ui-primitives')
    expect(hostSource).not.toMatch(/@deepseek-ai\/dsh-client-/)
    for (const file of await readdir(join(REPO_ROOT, 'dist'))) {
      expect(file).toMatch(/^(index|client)\.js$/)
    }

    const host = await import(/* @vite-ignore */ pathToFileURL(join(REPO_ROOT, 'dist/index.js')).href) as {
      inject: string[]
      apply(ctx: unknown): void
      Config: typeof ConfigSchema
    }
    expect(host.inject).toEqual(['fs', 'typert', 'storageDomain', 'agents', 'tools'])
    expect(typeof host.apply).toBe('function')
    expect(host.Config.parse({})).toEqual({
      decksRoot: 'local-prep',
      coachCommentLanguage: 'zh-en',
      defaultWpm: 150,
    })
    expect(host.Config.parse({ decksRoot: 'decks' }).decksRoot).toBe('decks')
  })

  it('registers a zero-side-effect lazy factory that mounts the tab when applied', async () => {
    const clientSource = await readFile(join(REPO_ROOT, 'dist/client.js'), 'utf8')
    expect(clientSource).not.toContain('@deepseek-ai/dsh-client-ui-primitives')
    expect(clientSource).not.toMatch(/require\('@deepseek-ai\//)

    interface FactoryModule { apply(ctx: unknown): void; inject?: string[] }
    interface Definition {
      id: string
      factory(require: (id: string) => unknown): FactoryModule
    }
    let definition: Definition | undefined
    interface StyleTag {
      textContent: string
      dataset: Record<string, string>
      remove(): void
    }
    const appended: StyleTag[] = []
    const removed: StyleTag[] = []
    const documentStub = {
      createElement: () => {
        const tag: StyleTag = {
          textContent: '',
          dataset: {},
          remove: () => { removed.push(tag) },
        }
        return tag
      },
      head: {
        appendChild: (tag: StyleTag) => {
          appended.push(tag)
        },
      },
    }
    const windowStub = {
      __ModuleLoader__: {
        load: (candidate: Definition) => {
          definition = candidate
        },
      },
    }

    new Function('window', 'document', clientSource)(windowStub, documentStub)
    if (definition === undefined) throw new Error('client bundle did not register a factory')
    expect(definition.id).toBe('@local/dsh-gd-practitioner')
    expect(appended).toHaveLength(0)

    const required: string[] = []
    const moduleTable: Record<string, unknown> = {
      react: React,
      'react/jsx-runtime': jsxRuntime,
      zod,
    }
    const factory = definition.factory((specifier: string) => {
      required.push(specifier)
      if (!(specifier in moduleTable)) throw new Error(`client bundle required unexpected module "${specifier}"`)
      return moduleTable[specifier]
    })
    expect([...new Set(required)].sort()).toEqual(['react', 'react/jsx-runtime', 'zod'])
    expect(appended).toHaveLength(0)
    expect(typeof factory.apply).toBe('function')
    expect(factory.inject).toEqual(['remote', 'slots', 'locale'])

    const registrations: Array<{ options: Record<string, unknown> }> = []
    let dictionary:
      | { namespace: string; dictionaries: Record<string, Record<string, string>> }
      | undefined
    const registered = (_name: string, factory_: () => unknown): void => { factory_() }
    const cleanups: Array<() => void> = []
    const ctx = {
      effect: (effect: () => unknown): void => {
        const cleanup = effect()
        if (typeof cleanup === 'function') cleanups.push(cleanup as () => void)
      },
      remote: { $mount: async () => async () => {} },
      locale: {
        register: (namespace: string, dictionaries: Record<string, Record<string, string>>) => {
          dictionary = { namespace, dictionaries }
          return () => {}
        },
        bind: () => (key: string) => key,
      },
      slots: {
        inject: registered,
        register: (options: Record<string, unknown>) => {
          registrations.push({ options })
          return () => {}
        },
      },
    }
    factory.apply(ctx)

    expect(appended).toHaveLength(1)
    expect(appended[0]?.dataset.plugin).toBe('@local/dsh-gd-practitioner')
    expect(appended[0]?.dataset.pluginCss).toBe('@local/dsh-gd-practitioner/scenario-drill')
    expect(appended[0]?.textContent).toContain('--dsw-alias-bg-base')
    for (const cleanup of cleanups) cleanup()
    expect(removed).toEqual(appended)
    expect(dictionary?.namespace).toBe('gd-practice')
    expect(Object.keys(dictionary?.dictionaries.en ?? {}).sort())
      .toEqual(Object.keys(dictionary?.dictionaries.zh ?? {}).sort())
    expect(registrations).toHaveLength(1)
    expect(registrations[0]?.options).toMatchObject({
      name: 'conversation.view',
      id: 'gd-scenario-drill',
      order: 20,
      locale: 'gd-practice',
    })
    expect((registrations[0]?.options.label as () => string)()).toBe('view.label')
  })
})
