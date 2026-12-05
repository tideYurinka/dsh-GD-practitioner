/**
 * `ctx.fs` stand-in backed by the real filesystem of a temporary workspace, so
 * deck loading and attempt storage run against real files instead of a mock.
 */
import { readFile, readdir } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'

import type { DshFileSystem } from '../../src/host/deck-fs.js'

/** A workspace filesystem rooted at one directory, with `cwd` overriding the base. */
export function testFileSystem(base: string): DshFileSystem {
  return {
    async resolve(path: string, options?: { cwd?: string }): Promise<string> {
      return isAbsolute(path) ? path : resolve(options?.cwd ?? base, path)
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
