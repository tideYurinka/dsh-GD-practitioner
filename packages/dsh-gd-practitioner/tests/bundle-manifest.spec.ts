import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'

import { load as parseYaml } from 'js-yaml'
import { describe, expect, it } from 'vitest'

import { compileCssModule } from '../tools/css-modules.js'

const packageRoot = process.cwd()

interface PackageManifest {
  name: string
  exports: Record<string, string>
  files: string[]
  dsh: {
    bundle: { patch: string }
    client: { platform: string; immediately?: boolean; inject?: string[] }
  }
}

async function readJson<T>(relativePath: string): Promise<T> {
  return JSON.parse(await readFile(join(packageRoot, relativePath), 'utf8')) as T
}

/** One loader patch entry; only the fields this bundle declares are read. */
interface PatchRow {
  insert: Array<{ id: string; name: string; config?: Record<string, unknown> }>
}

describe('bundle manifest', () => {
  it('declares both runtime entries, locales, and the icon as exported resources', async () => {
    const manifest = await readJson<PackageManifest>('package.json')

    expect(manifest.name).toBe('@local/dsh-gd-practitioner')
    expect(manifest.dsh.bundle.patch).toBe('./cordis.patch.yml')
    expect(manifest.dsh.client.platform).toBe('web')
    expect(manifest.exports['.']).toBe('./lib/host.js')
    expect(manifest.exports['./client']).toBe('./lib/client.js')
    expect(manifest.exports['./locale/*.json']).toBe('./locale/*.json')
    expect(manifest.exports['./icon']).toBe('./icon.svg')
    expect(manifest.files).toEqual(expect.arrayContaining([
      'lib/host.js', 'lib/client.js', 'cordis.patch.yml', 'icon.svg', 'locale/*.json',
    ]))
  })

  it('inserts exactly one plugin row and no other Harness plugin', async () => {
    const patch = parseYaml(await readFile(join(packageRoot, 'cordis.patch.yml'), 'utf8')) as PatchRow[]

    expect(patch).toHaveLength(1)
    expect(patch[0]?.insert).toHaveLength(1)
    const row = patch[0]?.insert[0]
    expect(row?.name).toBe('@local/dsh-gd-practitioner')
    expect(row?.id).toBe('gd-practitioner')
    // The bundle owns one row; agent presets and voice-input rows stay with their own bundles.
    expect(JSON.stringify(patch)).not.toMatch(/agent-preset|voice-input/iu)
  })

  it('ships English and Chinese display metadata with aligned message keys', async () => {
    const english = await readJson<{ meta: { title: string; description: string }; messages: Record<string, string> }>('locale/en.json')
    const chinese = await readJson<typeof english>('locale/zh.json')

    expect(english.meta.title).toBe('Scenario Drill')
    expect(chinese.meta.title).toBe('情景演练')
    expect(english.meta.description).not.toBe(chinese.meta.description)
    expect(Object.keys(english.messages).sort()).toEqual(Object.keys(chinese.messages).sort())
    expect(english.messages['view.label']).toBe('Scenario Drill')
    expect(chinese.messages['view.label']).toBe('情景演练')
  })

  it('ships an original SVG icon inside the 256 KiB limit', async () => {
    const icon = await readFile(join(packageRoot, 'icon.svg'))
    const size = (await stat(join(packageRoot, 'icon.svg'))).size

    expect(size).toBeLessThanOrEqual(256 * 1024)
    const source = icon.toString('utf8')
    expect(source).toContain('<svg')
    // Self-contained artwork: no external image or link references.
    expect(source).not.toMatch(/<image|href=|xlink:/u)
  })
})

describe('view styling', () => {
  const VIEW_CSS = 'src/client/ScenarioDrillView.module.css'
  const TREE_CSS = 'src/client/tree/ScenarioTree.module.css'
  const DIALOG_CSS = 'src/client/tree/ConfirmDialog.module.css'
  const DRILL_CSS = 'src/client/drill/DrillWorkspace.module.css'
  const REVIEW_CSS = 'src/client/review/AttemptReview.module.css'
  const STYLESHEETS = [VIEW_CSS, TREE_CSS, DIALOG_CSS, DRILL_CSS, REVIEW_CSS]

  it('derives every style from host design tokens and carries no literal color', async () => {
    for (const relative of STYLESHEETS) {
      const css = await readFile(join(packageRoot, relative), 'utf8')

      expect(css, relative).not.toMatch(/#[0-9a-f]{3,8}\b/iu)
      expect(css, relative).not.toMatch(/\brgba?\(|\bhsla?\(/u)
      const fontFamilies = [...css.matchAll(/font-family:\s*([^;]+);/gu)].map(match => match[1]?.trim() ?? '')
      expect(fontFamilies.length).toBeGreaterThan(0)
      expect(fontFamilies.every(value => value.startsWith('var('))).toBe(true)
      const tokens = css.match(/var\(--(?:dsw|ds)-[a-z0-9-]+\)/gu) ?? []
      expect(tokens.length).toBeGreaterThan(10)
      expect(tokens.every(token => /^var\(--(?:dsw-(?:alias|radius|elevation|font)-|ds-font-family-code|dsh-composer-height)/u.test(token)))
        .toBe(true)
    }
  })

  it('emits every CSS-module export as a plain class-name string', async () => {
    const compiled = await compileCssModule(join(packageRoot, VIEW_CSS), packageRoot)

    expect(compiled.tagId).toBe(VIEW_CSS)
    expect(compiled.exports.workspace).toMatch(/_[a-z]+$/u)
    expect(Object.values(compiled.exports).every(value => typeof value === 'string')).toBe(true)
  })

  it('fills the view, scrolls inside the drill pane, and keeps both docks centred', async () => {
    const viewCss = await readFile(join(packageRoot, VIEW_CSS), 'utf8')
    const treeCss = await readFile(join(packageRoot, TREE_CSS), 'utf8')
    const drillCss = await readFile(join(packageRoot, DRILL_CSS), 'utf8')

    // The root is a slot occupant: it has to fill the available box rather than
    // shrink to its content, and it owns the clip that keeps zones inside.
    expect(viewCss).toMatch(/\.workspace\s*\{[^}]*flex:\s*1 1 auto/u)
    expect(viewCss).toMatch(/\.workspace\s*\{[^}]*width:\s*100%/u)
    expect(viewCss).toMatch(/\.workspace\s*\{[^}]*height:\s*100%/u)
    expect(viewCss).toMatch(/\.workspace\s*\{[^}]*min-height:\s*0/u)
    expect(viewCss).toMatch(/\.workspace\s*\{[^}]*overflow:\s*hidden/u)
    // A skin may make `bg-base` transparent; the surface must still hold text.
    expect(viewCss).toMatch(/\.workspace\s*\{[^}]*background-color:\s*var\(--dsw-alias-bg-overlay\)/u)
    // The composer is an absolute overlay in this mode, so the dock clears it.
    expect(viewCss).toMatch(/\.workspace\s*\{[^}]*padding-bottom:\s*var\(--dsh-composer-height/u)
    // The split body and its right pane must be allowed to shrink and clip.
    expect(viewCss).toMatch(/\.body\s*\{[^}]*flex:\s*1 1 auto/u)
    expect(viewCss).toMatch(/\.body\s*\{[^}]*min-width:\s*0/u)
    expect(viewCss).toMatch(/\.body\s*\{[^}]*overflow:\s*hidden/u)
    expect(viewCss).toMatch(/\.pane\s*\{[^}]*overflow:\s*hidden/u)
    // The left tree fills its fixed column and scrolls itself.
    expect(treeCss).toMatch(/\.tree\s*\{[^}]*height:\s*100%/u)
    expect(treeCss).toMatch(/\.tree\s*\{[^}]*min-width:\s*0/u)
    expect(treeCss).toMatch(/\.tree\s*\{[^}]*overflow-y:\s*auto/u)
    // The drill workbench fills the right pane instead of shrinking to content.
    expect(drillCss).toMatch(/\.workspace\s*\{[^}]*flex:\s*1 1 auto/u)
    expect(drillCss).toMatch(/\.workspace\s*\{[^}]*width:\s*100%/u)
    expect(drillCss).toMatch(/\.workspace\s*\{[^}]*overflow:\s*hidden/u)
    expect(drillCss).toMatch(/\.paneWrap\s*\{[^}]*flex:\s*1 1 auto/u)
    expect(drillCss).toMatch(/\.paneWrap\s*\{[^}]*overflow:\s*hidden/u)
    // The deletion dialog is borderless and lifts off the page with the panel elevation.
    const dialogCss = await readFile(join(packageRoot, DIALOG_CSS), 'utf8')
    expect(dialogCss).toMatch(/\.dialog\s*\{[^}]*border:\s*0/u)
    expect(dialogCss).toMatch(/\.dialog\s*\{[^}]*box-shadow:\s*var\(--dsw-elevation-panel\)/u)
    expect(drillCss).toMatch(/\.pane\s*\{[^}]*overflow-y:\s*auto/u)
    // Equal side columns are what keep the primary button and the timer centred.
    expect(drillCss).toMatch(/\.dock\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\) auto minmax\(0, 1fr\)/u)
    expect(drillCss).toMatch(/\.timerBar\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\) auto minmax\(0, 1fr\)/u)
    expect(drillCss).toMatch(/\.frozenWait\s*\{[^}]*position:\s*absolute/u)
  })
})
