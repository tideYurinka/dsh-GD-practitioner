/**
 * Compile one CSS Module into a scoped stylesheet and its exported class names.
 *
 * lightningcss reports every export as a record carrying `name`, `composes`,
 * and `isReferenced`; components need the plain class-name string, so the
 * records are flattened here. A class that composes another class would need
 * both names joined, so such a stylesheet fails the build instead of shipping
 * without part of its styling.
 */
import { readFile } from 'node:fs/promises'
import { relative } from 'node:path'

import { transform } from 'lightningcss'

/** One compiled CSS Module. */
export interface CompiledCssModule {
  /** Minified stylesheet with every local class scoped. */
  css: string
  /** Local class name to the scoped class name the DOM must carry. */
  exports: Record<string, string>
  /** Package-relative module path, used as the injected style tag's id. */
  tagId: string
}

/**
 * Compile one stylesheet.
 * @param path - absolute path of the `*.module.css` file.
 * @param packageRoot - package directory `tagId` is made relative to.
 * @returns the scoped CSS, the class-name map, and the style tag id.
 */
export async function compileCssModule(path: string, packageRoot: string): Promise<CompiledCssModule> {
  const source = await readFile(path)
  const styled = transform({
    filename: path,
    code: source,
    cssModules: { pattern: '[hash]_[local]' },
    minify: true,
  })
  const exports: Record<string, string> = {}
  for (const [local, entry] of Object.entries(styled.exports ?? {})) {
    if (entry.composes.length > 0) {
      throw new Error(`build: ${path} composes '${local}' with another class; flatten it first`)
    }
    exports[local] = entry.name
  }
  return {
    css: styled.code.toString(),
    exports,
    tagId: relative(packageRoot, path).split('\\').join('/'),
  }
}
