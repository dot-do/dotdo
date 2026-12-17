import { expect } from 'vitest'
import ts from 'typescript'

// Type-check the generated module before exercising it with a local fetch double.
export function compileClient(source: string, fetch: typeof globalThis.fetch) {
  const file = 'generated-client.ts'
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
    strict: true, skipLibCheck: true, types: []
  }
  const host = ts.createCompilerHost(options)
  const readFile = host.readFile
  host.readFile = path => path === file ? source : readFile(path)
  const program = ts.createProgram([file], options, host)
  const errors = ts.getPreEmitDiagnostics(program)
  expect(errors.map(error => ts.flattenDiagnosticMessageText(error.messageText, '\n'))).toEqual([])
  let outputText = ''
  program.emit(undefined, (_, text) => { outputText = text })
  return new Function('exports', 'fetch', outputText + '\nreturn exports.createClient')({}, fetch)
}
