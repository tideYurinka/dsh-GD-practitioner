/**
 * UI compliance contract: feature styles consume host tokens only, and the
 * Client bundle imports no non-baseline Harness Client package.
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { REPO_ROOT } from './helpers/workspace'

const CLIENT_FILES = [
  'src/client/index.tsx',
  'src/client/ScenarioDrillView.tsx',
  'src/client/DrillPlayback.tsx',
  'src/client/DrillWorkspace.tsx',
  'src/client/FollowUpPanel.tsx',
  'src/client/api.ts',
  'src/client/attempt-note.ts',
  'src/client/attempt-stats.ts',
  'src/client/attempt-store.ts',
  'src/client/audio.ts',
  'src/client/confirm-dialog.tsx',
  'src/client/drill.ts',
  'src/client/follow-up.ts',
  'src/client/locale.ts',
  'src/client/message.ts',
  'src/client/preferences.ts',
  'src/client/ScenarioTree.tsx',
  'src/client/score-pie.tsx',
  'src/client/speech.ts',
  'src/client/styles.ts',
  'src/client/voice.tsx',
  'src/remote.ts',
]

const ALLOWED_TOKEN = /^var\(--(?:dsw-(?:alias|radius|elevation|font)-[a-z0-9-]+|ds-font-family-code)\)$/

describe('Scenario Drill UI contract', () => {
  it('styles the view with host theme tokens and no literal colors', async () => {
    const css = await readFile(join(REPO_ROOT, 'src/client/ScenarioDrillView.module.css'), 'utf8')

    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    expect(css).not.toMatch(/\b(?:rgb|rgba|hsl|hsla)\(/)
    expect(css).not.toMatch(/--dsw-[a-z0-9-]+\s*:/)

    for (const match of css.matchAll(/var\([^)]*\)/g)) {
      const token = match[0].replace(/\s+/g, '')
      expect(ALLOWED_TOKEN.test(token), `unexpected style token ${token}`).toBe(true)
    }
  })

  it('does not import non-baseline Harness Client packages', async () => {
    for (const file of CLIENT_FILES) {
      const source = await readFile(join(REPO_ROOT, file), 'utf8')
      expect(source).not.toContain('@deepseek-ai/dsh-client-ui-primitives')
      for (const match of source.matchAll(/import\s+(type\s+)?.*?from\s+'(@deepseek-ai\/[^']+)'/g)) {
        const isTypeOnly = match[1] !== undefined
        const specifier = match[2] ?? ''
        expect(
          isTypeOnly
            || specifier === '@deepseek-ai/dsh-typert-protocol'
            || specifier === '@deepseek-ai/dsh-typert-protocol/remote-info',
          `${file} value-imports ${specifier}`,
        ).toBe(true)
      }
    }
  })
})
