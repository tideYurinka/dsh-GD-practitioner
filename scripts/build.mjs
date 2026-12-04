/**
 * Emit the two runtime artifacts of the bundle:
 * - `dist/index.js`: the Host ESM entry, with DSH packages and runtime
 *   dependencies left external so the installing profile resolves them.
 * - `dist/client.js`: the browser artifact in the `window.__ModuleLoader__`
 *   lazy-factory format, with only the baseline platform modules external.
 *
 * CSS Modules are compiled to a class map plus one stylesheet. The stylesheet
 * text is inlined as the `__GD_STYLE_TEXT__` define so `src/client/styles.ts`
 * can install and remove it inside the plugin's own `apply` effect; the factory
 * itself only returns the plugin module.
 */
import { build } from 'esbuild'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const packageJson = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))

const CLIENT_EXTERNALS = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  'zod',
]

const outDir = join(root, 'dist')
const buildDir = join(root, '.build')
await rm(outDir, { recursive: true, force: true })
await rm(buildDir, { recursive: true, force: true })
await mkdir(outDir, { recursive: true })
await mkdir(buildDir, { recursive: true })

await build({
  absWorkingDir: root,
  entryPoints: [join(root, 'src/index.ts')],
  outfile: join(outDir, 'index.js'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  packages: 'external',
  sourcemap: false,
  logLevel: 'warning',
})

const clientOptions = {
  absWorkingDir: root,
  entryPoints: [join(root, 'src/client/index.tsx')],
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  jsx: 'automatic',
  external: CLIENT_EXTERNALS,
  loader: {
    '.module.css': 'local-css',
    '.svg': 'dataurl',
  },
  sourcemap: false,
  logLevel: 'warning',
}

// First pass produces the compiled stylesheet; class names are path-derived,
// so the second pass emits the same stylesheet beside the real bundle.
const cssPassPath = join(buildDir, 'css-pass.cjs')
await build({ ...clientOptions, outfile: cssPassPath })
const stylesheet = await readFile(cssPassPath.replace(/\.cjs$/, '.css'), 'utf8')

const clientBodyPath = join(buildDir, 'client.cjs')
await build({
  ...clientOptions,
  outfile: clientBodyPath,
  define: { __GD_STYLE_TEXT__: JSON.stringify(stylesheet) },
})
const recompiledStylesheet = await readFile(clientBodyPath.replace(/\.cjs$/, '.css'), 'utf8')
if (recompiledStylesheet !== stylesheet) {
  throw new Error('client stylesheet changed between the CSS pass and the bundle pass')
}

const body = await readFile(clientBodyPath, 'utf8')
const artifact = [
  'window.__ModuleLoader__.load({',
  `  id: ${JSON.stringify(packageJson.name)},`,
  '  factory(require) {',
  '    const module = { exports: {} };',
  '    const exports = module.exports;',
  body,
  '    return module.exports;',
  '  },',
  '});',
  '',
].join('\n')
await writeFile(join(outDir, 'client.js'), artifact)
await rm(buildDir, { recursive: true, force: true })
