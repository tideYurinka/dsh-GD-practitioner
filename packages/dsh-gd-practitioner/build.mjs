/**
 * Build both bundle halves:
 *  - `lib/host.js`: one ESM Host entry, externalizing the Harness packages and
 *    the declared runtime dependencies.
 *  - `lib/client.js`: a zero-top-level-side-effect browser artifact that only
 *    registers a lazy factory through `window.__ModuleLoader__.load`, resolving
 *    baseline modules through the loader's `require` and injecting its CSS
 *    Modules stylesheet at factory time.
 *
 * The final checks run against the emitted bytes, so a broken contract fails the
 * build instead of shipping.
 */
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { build } from 'esbuild'

import { compileCssModule } from './tools/css-modules.ts'
import { transpileTypeScript, usesStandardDecorators } from './tools/ts-decorators.ts'

const packageRoot = dirname(fileURLToPath(import.meta.url))
const manifest = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'))
const PACKAGE_NAME = manifest.name
const OUTPUT_DIR = join(packageRoot, 'lib')
const SHIPPED_LOCALES = ['en', 'zh']

/** Host modules the installed Harness resolves at runtime, never bundled. */
const HARNESS_EXTERNALS = ['@deepseek-ai/cordis', '@deepseek-ai/dsh-typert-protocol']

/** Lower standard decorators before esbuild parses the module. */
const standardDecorators = {
  name: 'gd-standard-decorators',
  setup(context) {
    context.onLoad({ filter: /\.[cm]?tsx?$/ }, async args => {
      const source = await readFile(args.path, 'utf8')
      if (!usesStandardDecorators(source)) return undefined
      return { contents: transpileTypeScript(source, args.path), loader: 'js' }
    })
  },
}

/** Compile `*.module.css` to hashed class names plus one injected stylesheet. */
const cssModules = {
  name: 'gd-css-modules',
  setup(context) {
    context.onLoad({ filter: /\.module\.css$/ }, async args => {
      const { css, exports, tagId } = await compileCssModule(args.path, packageRoot)
      const contents = [
        `const css = ${JSON.stringify(css)};`,
        `const tagId = ${JSON.stringify(tagId)};`,
        "if (typeof document !== 'undefined' && document.querySelector('style[data-plugin-css=\"' + tagId + '\"]') === null) {",
        "  const tag = document.createElement('style');",
        `  tag.dataset.plugin = ${JSON.stringify(PACKAGE_NAME)};`,
        '  tag.dataset.pluginCss = tagId;',
        '  tag.textContent = css;',
        '  document.head.appendChild(tag);',
        '}',
        `export default ${JSON.stringify(exports)};`,
      ].join('\n')
      return { contents, loader: 'js' }
    })
  },
}

function assert(condition, message) {
  if (!condition) throw new Error(`build: ${message}`)
}

/** Wrap the CommonJS bundle in the loader's lazy-factory shell. */
function wrapClientBundle(body) {
  return [
    'window.__ModuleLoader__.load({',
    `\tid: ${JSON.stringify(PACKAGE_NAME)},`,
    '\tfactory: (require) => {',
    '\t\tvar module = { exports: {} };',
    '\t\tvar exports = module.exports;',
    body,
    '\t\treturn module.exports;',
    '\t},',
    '});',
    '',
  ].join('\n')
}

/** Verify the emitted client artifact against the loader contract. */
function verifyClientBundle(code) {
  assert(code.trimStart().startsWith('window.__ModuleLoader__.load({'), 'client entry must register one lazy factory')
  assert(code.split('__ModuleLoader__.load(').length === 2, 'client entry must call the loader exactly once')
  assert(!/^\s*import\s/mu.test(code), 'client bundle must not keep static imports')
  assert(!code.includes('@deepseek-ai/dsh-client-ui-primitives'), 'client bundle must not pull UI primitives')
  assert(code.includes('require("react/jsx-runtime")'), 'client bundle must externalize the JSX runtime')
  assert(code.includes('require("react")'), 'client bundle must externalize React')
  // A CSS Module export must be a class-name string; a raw lightningcss record
  // would render `class="[object Object]"` and remove every rule from the page.
  assert(!code.includes('"isReferenced"'), 'CSS module exports must be class-name strings')

  let descriptor
  const fakeWindow = { __ModuleLoader__: { load: value => { descriptor = value } } }
  // The artifact is a browser script, so it is evaluated as one.
  new Function('window', code)(fakeWindow)
  assert(descriptor?.id === PACKAGE_NAME, 'client factory must be registered under the package name')
  assert(typeof descriptor.factory === 'function', 'client entry must expose a lazy factory')
  const plugin = descriptor.factory(name => {
    assert(['react', 'react/jsx-runtime'].includes(name), `unexpected client external ${name}`)
    return {}
  })
  assert(typeof plugin.apply === 'function', 'client factory must return the Cordis plugin apply')
  assert(Array.isArray(plugin.inject), 'client factory must declare its injected services')
}

/** Verify the emitted host artifact loads and exposes the plugin surface. */
async function verifyHostBundle(path) {
  const host = await import(`${path}?built=${Date.now().toString(36)}`)
  assert(typeof host.apply === 'function', 'host entry must export apply')
  assert(Array.isArray(host.inject), 'host entry must declare its injected services')
  assert(typeof host.Config === 'function', 'host entry must export the row Config schema')
  const defaults = host.Config({})
  assert(defaults.decksRoot === 'local-prep', 'Config must default decksRoot to local-prep')
  assert(defaults.defaultWpm === 150, 'Config must default the reading pace to 150 wpm')
}

async function verifyLocales() {
  const messages = new Map()
  for (const name of SHIPPED_LOCALES) {
    const file = join(packageRoot, 'locale', `${name}.json`)
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    assert(typeof parsed.meta?.title === 'string' && parsed.meta.title !== '', `${name}.json needs meta.title`)
    assert(typeof parsed.meta?.description === 'string' && parsed.meta.description !== '', `${name}.json needs meta.description`)
    messages.set(name, parsed.messages)
  }
  const english = Object.keys(messages.get('en') ?? {}).sort()
  const chinese = Object.keys(messages.get('zh') ?? {}).sort()
  assert(english.length > 0, 'locale messages must not be empty')
  assert(english.join() === chinese.join(), 'en and zh messages must carry the same keys')
}

async function verifyIcon() {
  const file = join(packageRoot, 'icon.svg')
  const icon = await readFile(file)
  assert(icon.length <= 256 * 1024, 'icon must stay within 256 KiB')
  assert(icon.toString('utf8').includes('<svg'), 'icon must be an SVG image')
}

await rm(OUTPUT_DIR, { recursive: true, force: true })
await mkdir(OUTPUT_DIR, { recursive: true })

await build({
  entryPoints: [join(packageRoot, 'src/host/index.ts')],
  outfile: join(OUTPUT_DIR, 'host.js'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node24',
  packages: 'external',
  legalComments: 'none',
  plugins: [standardDecorators],
})

const clientBuild = await build({
  entryPoints: [join(packageRoot, 'src/client/index.ts')],
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  jsx: 'automatic',
  packages: 'external',
  write: false,
  legalComments: 'none',
  plugins: [standardDecorators, cssModules],
})

const clientSource = wrapClientBundle(clientBuild.outputFiles[0].text)
await writeFile(join(OUTPUT_DIR, 'client.js'), clientSource, 'utf8')

const clientCode = await readFile(join(OUTPUT_DIR, 'client.js'), 'utf8')
verifyClientBundle(clientCode)
await verifyHostBundle(join(OUTPUT_DIR, 'host.js'))
await verifyLocales()
await verifyIcon()

const hostSize = (await stat(join(OUTPUT_DIR, 'host.js'))).size
const clientSize = (await stat(join(OUTPUT_DIR, 'client.js'))).size
console.log(`built ${PACKAGE_NAME}: host.js ${String(hostSize)} B, client.js ${String(clientSize)} B`)
