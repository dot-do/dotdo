// Temporary streams with authenticated HTTP or Worker-only ingestion. No sinks.
import assert from 'node:assert/strict'
import { withStreams } from './pipeline-streams.mjs'
import { buildWorker } from '../build.mjs'
import { session } from './pipeline-session.mjs'
import { event } from './k2-fixture.mjs'
import { withWorker } from './pipeline-worker.mjs'

const worker = process.argv[3] === '--worker'
const bulk = worker && process.argv[4] === '--bulk'
assert.deepEqual(process.argv.slice(2), worker ? ['--semantics', '--worker', ...(bulk ? ['--bulk'] : [])] : ['--semantics'])
const { account, token } = await session()
let stopped = false
for (const signal of ['SIGINT','SIGTERM']) process.on(signal, () => { stopped = true })
const info = { account: 'Semantics.dev', started: new Date().toISOString(), width: bulk ? 500 : 100, rowBytes: 700,
  verifiedRows: null, sink: false, cleanup: {}, ...(worker
    ? { mode: 'Worker binding', perTrial: 5000, trials: [] }
    : { mode: 'authenticated HTTP', streams: 1, concurrency: 1, target: 5000, attemptedRows: 0,
        rowsWithSuccessResponse: 0, statuses: {}, requestMs: [] }) }

async function measure(url, bearer) {
  const t0 = Date.now()
  for (let b = 0; b < 50; b++) {
    assert(!stopped && Date.now() - t0 < 120000, 'Stopped')
    const sentMs = Date.now()
    const rows = Array.from({ length: 100 }, (_, i) => event(b * 100 + i, sentMs))
    assert(rows.every(row => Buffer.byteLength(JSON.stringify(row)) === 700))
    const body = JSON.stringify(rows)
    const start = Date.now()
    info.attemptedRows += rows.length
    const reply = await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { authorization: bearer, 'content-type': 'application/json' }, body })
    await reply.arrayBuffer()
    info.statuses[reply.status] = (info.statuses[reply.status] ?? 0) + 1
    if (!reply.ok) throw Error('Ingress HTTP ' + reply.status)
    info.requestMs.push(Date.now() - start)
    info.rowsWithSuccessResponse += rows.length
  }
  info.elapsedMs = Date.now() - t0
  info.rowsPerSecThroughResponse = Math.round(1000 * info.rowsWithSuccessResponse / info.elapsedMs)
  const sorted = [...info.requestMs].sort((a,b) => a-b)
  info.requestP50Ms = sorted[24]
  info.requestP99Ms = sorted[49]
}

async function benchmark(list) {
  const script = await buildWorker(import.meta.dirname, 'pipeline-binding.mjs')
  const bindings = list.map(({ id }, i) => ({ type: 'pipelines', name: 'STREAM' + i, stream: id }))
  bindings.push({ type: 'json', name: 'WIDTH', json: info.width })
  await withWorker({ account, token, bindings, script, cleanup: info.cleanup }, async invoke => {
    for (const route of ['/serial','/parallel','/sharded']) {
      assert(!stopped)
      const run = await invoke(route)
      info.trials.push(run)
      assert(run.accepted === 5000 && run.attempted === 5000 && run.errors === 0 && run.requestMs.length === 5000 / info.width)
    }
  })
}

try {
  await withStreams({ account, token, count: worker ? 4 : 1, http: !worker, stopped: () => stopped, cleanup: info.cleanup },
    worker ? benchmark : ([stream]) => measure(stream.endpoint, 'Bearer ' + token))
} catch (err) {
  info.failure = /^(Ingress HTTP|Control |Worker )/.test(err.message) ? err.message : err.name
  process.exitCode = 1
} finally {
  info.finished = new Date().toISOString()
  console.log(JSON.stringify(info, null, 2))
}
