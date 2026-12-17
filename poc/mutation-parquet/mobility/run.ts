import { writeFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import { session } from '../transport/pipeline-session.mjs'
import { withWorker } from '../transport/pipeline-worker.mjs'
import { laboratory, simulate, type Command } from './runtime.ts'
import { exercise } from './trial.mjs'

assert(
  process.argv.length === 3 && ['--semantics', '--local'].includes(process.argv[2]),
  'Use --local or --semantics'
)
const live = process.argv[2] === '--semantics'
type Invoke = (path: string, command: Command) => Promise<Record<string, unknown>>
type Report = {
  started: string
  cleanup: Record<string, unknown>
  ok?: boolean
  failure?: string
  finished?: string
  placement?: unknown
}
const report: Report = { started: new Date().toISOString(), cleanup: {} }
try {
  await laboratory(async (env) => {
    if (!live) return simulate(env, (remote) => exercise({ ...env, remote, faults: true }, report))
    const auth = await session()
    const bindings = [
      { name: 'PROBES', type: 'durable_object_namespace', class_name: 'Probe' },
      { name: 'ROLE', type: 'plain_text', text: 'managed' },
      { name: 'LIVE', type: 'json', json: true },
      { name: 'KEY', type: 'secret_text', text: env.key },
    ]
    await withWorker(
      {
        ...auth,
        bindings,
        script: env.script,
        settleMs: 45000,
        sqliteProbe: true,
        mobility: true,
        cleanup: report.cleanup,
      },
      async (invoke: Invoke, namespace: string) => {
        const remote = async (cmd: Command) => {
          let result
          for (let n = 0; ; n++) {
            try {
              result = await invoke('/apply', cmd)
              break
            } catch (e) {
              if (
                n === 2 ||
                cmd.action === 'write' ||
                !(e instanceof Error) ||
                !['TimeoutError', 'TypeError'].includes(e.name)
              )
                throw e
              console.error('retry', cmd.action)
            }
          }
          delete result.clientMs
          console.error(cmd.epoch ?? 'registry', cmd.action, result.rejected ?? 'ok')
          return result
        }
        await exercise({ ...env, live, remote, namespace }, report)
      }
    )
  })
  report.ok = true
} catch (e) {
  report.ok = false
  const error = e instanceof Error ? e : Error('Unexpected transfer failure')
  const why = error.message
    .split('\n')[0]
    .replace(/[A-Za-z0-9_-]{24,}/g, '…')
    .slice(0, 130)
  report.failure = why
  console.error(
    why,
    error.stack
      ?.split('\n')
      .filter((l) => l.startsWith('    at '))
      .slice(0, 2)
  )
  process.exitCode = 1
} finally {
  report.finished = new Date().toISOString()
  const file = (live ? 'live-' : 'local-') + Date.now() + '.json'
  await writeFile(import.meta.dirname + '/' + file, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
  console.log(file, { ok: report.ok, placement: report.placement, cleanup: report.cleanup })
}
