/**
 * Standard (TC39 stage 3) TypeScript decorators are not understood by esbuild's
 * TS transform, so both the bundler and the Vitest pipeline lower them through
 * the TypeScript compiler first. Mirrors how the Harness itself compiles its
 * Remote-capable packages.
 */
import ts from 'typescript'

const DECORATOR_SYNTAX = /^\s*@[A-Za-z_$][\w$]*/m

/** Whether a module uses decorator syntax that has to be lowered before bundling. */
export function usesStandardDecorators(code: string): boolean {
  return DECORATOR_SYNTAX.test(code)
}

/**
 * Lower decorators, JSX, and type syntax of one TypeScript module.
 * @param code - module source.
 * @param fileName - source path controlling JSX handling.
 * @returns compiled JavaScript without a source map.
 */
export function transpileTypeScript(code: string, fileName: string): string {
  const result = ts.transpileModule(code, {
    fileName,
    compilerOptions: {
      target: ts.ScriptTarget.ES2024,
      module: ts.ModuleKind.ESNext,
      jsx: fileName.endsWith('x') ? ts.JsxEmit.ReactJSX : undefined,
      useDefineForClassFields: true,
    },
  })
  return result.outputText
}
