import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
export const FIXTURE_DECK = join(REPO_ROOT, 'schemas/fixtures/sample-deck')

export interface TestWorkspace {
  root: string
  decksRoot: string
  cleanup(): Promise<void>
}

/**
 * Copy the desensitized `sample-deck` fixture into a fresh temporary workspace.
 * @returns the workspace root, its relative decks root, and a cleanup callback.
 */
export async function createWorkspace(): Promise<TestWorkspace> {
  const base = join(REPO_ROOT, 'tests/.tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'ws-'))
  await cp(FIXTURE_DECK, join(root, 'decks/sample-deck'), { recursive: true })
  return {
    root,
    decksRoot: 'decks',
    cleanup: () => rm(root, { recursive: true, force: true }),
  }
}
