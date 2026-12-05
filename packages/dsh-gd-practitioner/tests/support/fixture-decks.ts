/**
 * Test support for the deck seams: a throwaway `local-prep` workspace seeded
 * with the repository's desensitized `sample-deck` fixture, and a Node-backed
 * `DeckFs` so the loader runs against real files rather than a mock.
 */
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import type { DeckDirEntry, DeckFs } from '../../src/host/deck-loader.js'

/**
 * Repository fixture the seams are verified against. Resolved from the package
 * root, which is the working directory Vitest runs both environments in.
 */
export const SAMPLE_DECK_DIR = resolve(process.cwd(), '../../schemas/fixtures/sample-deck')

/** Real filesystem backed by `node:fs`; the tests own the directory it reads. */
export function createNodeDeckFs(): DeckFs {
  return {
    async listDir(path: string): Promise<DeckDirEntry[]> {
      const entries = await readdir(path, { withFileTypes: true })
      return entries.map(entry => ({
        name: entry.name,
        kind: entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other',
      }))
    },
    readText: (path: string) => readFile(path, 'utf8'),
  }
}

/** A temporary decks root holding one copy of `sample-deck`. */
export interface FixtureWorkspace {
  /** Directory the decks root sits in; relative Host paths resolve from here. */
  base: string
  /** Decks root the loader scans. */
  root: string
  /** Absolute path of the copied `sample-deck` directory. */
  deckDir: string
  dispose(): Promise<void>
}

/** Create a temporary `<tmp>/local-prep/sample-deck` copy of the fixture. */
export async function createFixtureWorkspace(): Promise<FixtureWorkspace> {
  const base = await mkdtemp(join(tmpdir(), 'gd-deck-'))
  const root = join(base, 'local-prep')
  const deckDir = join(root, 'sample-deck')
  await mkdir(root, { recursive: true })
  await cp(SAMPLE_DECK_DIR, deckDir, { recursive: true })
  return {
    base,
    root,
    deckDir,
    async dispose(): Promise<void> {
      await rm(base, { recursive: true, force: true })
    },
  }
}

/** Write one file below a workspace, creating parent directories. */
export async function writeFixtureFile(base: string, relativePath: string, content: string): Promise<void> {
  const target = join(base, relativePath)
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, content, 'utf8')
}

/** Remove one file or directory below a workspace. */
export async function removeFixturePath(base: string, relativePath: string): Promise<void> {
  await rm(join(base, relativePath), { recursive: true, force: true })
}
