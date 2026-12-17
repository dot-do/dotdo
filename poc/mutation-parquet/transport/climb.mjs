// One authorized Semantics.dev run. No access to configured streams or sinks.
import assert from 'node:assert/strict'
import { withStreams } from './pipeline-streams.mjs'
import { writeFile } from 'node:fs/promises'
import { buildWorker } from '../build.mjs'
import { session } from './pipeline-session.mjs'
import { withWorker } from './pipeline-worker.mjs'
import { plan, totalRows } from './climb-worker.mjs'
import { checkPhase, choose, finalize } from './climb-stats.mjs'

assert.deepEqual(process.argv.slice(2), ['--semantics'])
assert(totalRows < 280000 && totalRows * 702 < 200e6)
const { account, token } = await session()
const script = await buildWorker(import.meta.dirname, 'climb-worker.mjs')
const receipt = { account: 'Semantics.dev', started: new Date().toISOString(), streams: 1, rowBytes: 700,
  sink: false, verifiedRows: null, cleanup: {} }
let stopped = false, attempted = 0
for (const s of ['SIGINT','SIGTERM']) process.on(s, () => { stopped = true })

async function run(invoke) {
  async function phase(label, path = '/' + label) {
    const { jobs } = plan(path)
    attempted += jobs.reduce((n,spec) => n + spec[2], 0)
    assert(!stopped && attempted <= totalRows)
    const result = await invoke(path) // No replay of failed or ambiguous requests.
    receipt[label] = result
    checkPhase(result, jobs)
    console.log(label, result.runs.map(r => r.rowsPerSec))
  }
  await phase('warmup')
  await phase('forward')
  await phase('reverse')
  await phase('confirm', '/confirm/' + choose(receipt).winner)
  receipt.summary = finalize(receipt)
}

try {
  await withStreams({ account, token, count: 1, stopped: () => stopped, cleanup: receipt.cleanup }, ([stream]) =>
    withWorker({ account, token, script, cleanup: receipt.cleanup, settleMs: 30000,
      bindings: [{ type: 'pipelines', name: 'STREAM', stream: stream.id }] }, run))
} catch (err) {
  receipt.failure = /^(Control |Worker )/.test(err.message) ? err.message : err.name
  process.exitCode = 1
} finally {
  receipt.finished = new Date().toISOString()
  const file = 'climb-' + Date.now() + '.json'
  await writeFile(new URL(file, import.meta.url), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' })
  console.log(file, receipt.cleanup, receipt.failure ?? receipt.summary?.validation)
}
