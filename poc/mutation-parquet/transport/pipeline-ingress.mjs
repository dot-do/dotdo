// Temporary streams with authenticated HTTP or Worker-only ingestion. No sinks.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'
import { session } from './pipeline-session.mjs'
import { event } from './k2-fixture.mjs'
import { withWorker } from './pipeline-worker.mjs'

const worker = process.argv[3] === '--worker'
const bulk = worker && process.argv[4] === '--bulk'
assert.deepEqual(process.argv.slice(2), worker ? ['--semantics', '--worker', ...(bulk ? ['--bulk'] : [])] : ['--semantics'])
const { account, token } = await session()
const base = 'https://api.cloudflare.com/client/v4/accounts/' + account
const streams = '/pipelines/v1/streams'
const names = Array.from({ length: worker ? 4 : 1 }, () => 'pq_cdc_' + randomBytes(10).toString('hex'))
const fields = Object.entries(event(0, Date.now())).map(([name, value]) =>
  ({ name, type: typeof value === 'number' ? 'int64' : 'string', required: true }))
let stopped = false
for (const signal of ['SIGINT','SIGTERM']) process.on(signal, () => { stopped = true })
const info = { account: 'Semantics.dev', started: new Date().toISOString(), width: bulk ? 500 : 100, rowBytes: 700,
  verifiedRows: null, sink: false, cleanup: {}, ...(worker
    ? { mode: 'Worker binding', perTrial: 5000, trials: [] }
    : { mode: 'authenticated HTTP', streams: 1, concurrency: 1, target: 5000, attemptedRows: 0,
        rowsWithSuccessResponse: 0, statuses: {}, requestMs: [] }) }

async function api(path, method = 'GET', value) {
  const reply = await fetch(base + path, { method, redirect: 'error', signal: AbortSignal.timeout(20000),
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: value ? JSON.stringify(value) : undefined })
  const data = await reply.json().catch(() => ({}))
  if (!reply.ok || !data.success) throw Error('Control ' + method + ' HTTP ' + reply.status + ' code ' + Number(data.errors?.[0]?.code))
  return data
}
const validId = id => /^[a-f0-9]{32}$/.test(id)
async function inventory() {
  const { result, result_info } = await api(streams + '?per_page=100')
  assert(Array.isArray(result) && result.length < 100 && (!result_info?.total_count || result_info.total_count === result.length),
    'Stream inventory incomplete')
  return result
}
async function retry(fn) {
  for (let n = 0; ; n++) {
    try { return await fn() }
    catch (err) { if (n === 5) throw err; await pause(1000 * (n + 1)) }
  }
}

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

const created = new Map()
async function create(name) {
  console.error('Temporary stream', name)
  created.set(name, null)
  const { result } = await api(streams, 'POST', { name, http: { enabled: !worker, authentication: true }, schema: { fields } })
  assert(result.name === name && validId(result.id), 'Wrong stream')
  const id = result.id
  created.set(name, id)
  const { result: actual } = await api(streams + '/' + id)
  assert(actual.id === id && actual.name === name && actual.http?.enabled === !worker, 'Unexpected stream mode')
  if (!worker) {
    assert(actual.http.authentication === true)
    const origin = 'https://' + id + '.ingest.cloudflare.com'
    assert([origin, origin + '/', origin + '/v1'].includes(actual.endpoint), 'Unexpected stream endpoint')
  }
  assert(fields.every(f => actual.schema?.fields.some(s => s.name === f.name && s.type === f.type)), 'Wrong fields')
  return actual
}

async function benchmark(list) {
  const { build } = await import('esbuild')
  const { outputFiles } = await build({ entryPoints: [import.meta.dirname + '/pipeline-binding.mjs'],
    bundle: true, format: 'esm', write: false, target: 'es2022' })
  const bindings = list.map(({ id }, i) => ({ type: 'pipelines', name: 'STREAM' + i, stream: id }))
  bindings.push({ type: 'json', name: 'WIDTH', json: info.width })
  await withWorker({ account, token, bindings, script: outputFiles[0].text, cleanup: info.cleanup }, async invoke => {
    for (const route of ['/serial','/parallel','/sharded']) {
      assert(!stopped)
      const run = await invoke(route)
      info.trials.push(run)
      assert(run.accepted === 5000 && run.attempted === 5000 && run.errors === 0 && run.requestMs.length === 5000 / info.width)
    }
  })
}

const before = await inventory()
assert(before.length + names.length <= 20 && before.every(s => !names.includes(s.name)), 'Quota or name conflict')
try {
  const list = []
  for (const name of names) {
    assert(!stopped)
    list.push(await create(name))
  }
  await pause(5000)
  if (worker) await benchmark(list)
  else await measure(list[0].endpoint, 'Bearer ' + token)
} catch (err) {
  info.failure = /^(Ingress HTTP|Control |Worker )/.test(err.message) ? err.message : err.name
  process.exitCode = 1
} finally {
  await retry(async () => {
    const isOurs = s => created.has(s.name) || [...created.values()].includes(s.id)
    for (const item of (await inventory()).filter(isOurs)) {
      const id = created.get(item.name)
      assert(created.has(item.name) && validId(item.id) && (!id || item.id === id))
      await api(streams + '/' + item.id, 'DELETE')
    }
    assert((await inventory()).every(s => !isOurs(s)))
  })
  if (worker) info.cleanup.streamsAbsent = created.size
  else info.cleanup.streamAbsent = true
  info.finished = new Date().toISOString()
  console.log(JSON.stringify(info, null, 2))
}
