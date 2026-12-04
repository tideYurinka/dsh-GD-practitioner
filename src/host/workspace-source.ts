/** `ctx.fs`-backed deck access: reads follow the workspace backend, not `.gitignore`. */
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import type { DeckSource, DeckSourceEntry } from '../deck/loader'

export function createDeckSource(fs: FileSystem): DeckSource {
  return {
    async stat(path) {
      const info = await fs.stat(await fs.resolve(path))
      return info === undefined ? undefined : { type: info.type }
    },
    async listDir(path) {
      const entries = await fs.listDir(await fs.resolve(path))
      return entries.map((entry): DeckSourceEntry => ({ name: entry.name, type: entry.type }))
    },
    async readText(path) {
      return fs.readText(await fs.resolve(path))
    },
  }
}
