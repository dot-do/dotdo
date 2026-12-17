import { expect } from 'vitest'
import ts from 'typescript'

// Exercise the generated SDK against a local fetch double using these fixed fixtures.
export function compileClient(source: string, fetch: typeof globalThis.fetch) {
  const { outputText, diagnostics } = ts.transpileModule(source, {
    reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
  })
  expect(diagnostics).toEqual([])
  return new Function('exports', 'fetch', outputText + '\nreturn exports.createClient')({}, fetch)
}
