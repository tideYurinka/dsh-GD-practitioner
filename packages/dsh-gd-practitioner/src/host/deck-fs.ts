/**
 * Binds the loader to DSH's workspace filesystem (`ctx.fs`) so decks under
 * `local-prep/` are read exactly as on disk, independent of `.gitignore`.
 */
import type { DeckDirEntry, DeckFs } from './deck-loader.js'

/** The `ctx.fs` surface deck loading needs; the Host service supplies the rest. */
export interface DshFileSystem<Target = unknown> {
  resolve(path: string, options?: { cwd?: string }): Promise<Target>
  processPath(target: Target): string
  listDir(target: Target): Promise<ReadonlyArray<{ name: string; type: string }>>
  readText(target: Target): Promise<string>
}

function toKind(type: string): DeckDirEntry['kind'] {
  if (type === 'directory') return 'directory'
  if (type === 'file') return 'file'
  return 'other'
}

/** A loader filesystem plus the host path of the decks root it is bound to. */
export interface BoundDeckFs {
  deckFs: DeckFs
  root: string
}

/**
 * Resolve the configured decks root once and read every deck below it through
 * `ctx.fs`.
 * @param fs - the workspace filesystem service.
 * @param decksRoot - configured decks root; absolute, or relative to `cwd`.
 * @param cwd - workspace root of the calling Session, or omitted for the Host working directory.
 * @returns the loader filesystem and the resolved root shown by the view.
 */
export async function bindDeckFs(
  fs: DshFileSystem,
  decksRoot: string,
  cwd?: string,
): Promise<BoundDeckFs> {
  const root = fs.processPath(await fs.resolve(decksRoot, cwd === undefined ? undefined : { cwd }))
  return {
    root,
    deckFs: {
      async listDir(path: string): Promise<DeckDirEntry[]> {
        const entries = await fs.listDir(await fs.resolve(path))
        return entries.map(entry => ({ name: entry.name, kind: toKind(entry.type) }))
      },
      async readText(path: string): Promise<string> {
        return fs.readText(await fs.resolve(path))
      },
    },
  }
}
