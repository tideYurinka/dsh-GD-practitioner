import { defineConfig } from 'vitest/config'

import { transpileTypeScript, usesStandardDecorators } from './tools/ts-decorators.js'

/** Lower standard decorators before Vite's TypeScript transform parses them. */
function standardDecorators() {
  return {
    name: 'gd-standard-decorators',
    enforce: 'pre' as const,
    transform(code: string, id: string) {
      const file = id.split('?', 1)[0] ?? id
      if (!/\.[cm]?tsx?$/.test(file) || !usesStandardDecorators(code)) return undefined
      return { code: transpileTypeScript(code, file), map: null }
    },
  }
}

export default defineConfig({
  plugins: [standardDecorators()],
  esbuild: { jsx: 'automatic' },
  test: {
    include: ['tests/**/*.spec.ts', 'tests/**/*.spec.tsx'],
    environment: 'node',
    css: { modules: { classNameStrategy: 'non-scoped' } },
    restoreMocks: true,
  },
})
