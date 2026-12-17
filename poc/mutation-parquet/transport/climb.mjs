// One authorized Semantics.dev run. No access to configured streams or sinks.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { setTimeout as pause } from 'node:timers/promises'
import { build } from 'esbuild'
import { session } from './pipeline-session.mjs'
import { withWorker } from './pipeline-worker.mjs'
import { event } from './k2-fixture.mjs'
import { plan, totalRows } from './climb-worker.mjs'
import { checkPhase, choose, finalize } from './climb-stats.mjs'

assert.deepEqual(process.argv.slice(2), ['--semantics'])
assert(totalRows < 280000 && totalRows * 702 < 200e6)
const { account, token } = await session()
const url = 'https://api.cloudflare.com/client/v4/accounts/' + account + '/pipelines/v1/streams'
const name = 'pq_climb_' + randomBytes(10).toString('hex')
const fields = Object.entries(event(0, Date.now())).map(([name, v]) =>
  ({ name, type: typeof v === 'number' ? 'int64' : 'string', required: true }))
const { outputFiles } = await build({ entryPoints: [import.meta.dirname + '/climb-worker.mjs'],
  bundle: true, format: 'esm', write: false, target: 'es2022' })
const receipt = { account: 'Semantics.dev', started: new Date().toISOString(), streams: 1, rowBytes: 700,
  sink: false, verifiedRows: null, cleanup: {} }
let id, stopped = false, attempted = 0
for (const s of ['SIGINT','SIGTERM']) process.on(s, () => { stopped = true })
const validId = value => /^[a-f0-9]{32}$/.test(value)
async function api(path, method = 'GET', value) {
  const r = await fetch(url + path, { method, redirect: 'error', signal: AbortSignal.timeout(20000),
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: value && JSON.stringify(value) })
  const body = await r.json().catch(() => ({}))
  if (!r.ok || !body.success) throw Error('Control ' + method + ' HTTP ' + r.status + ' code ' + Number(body.errors?.[0]?.code))
  return body
}
async function inventory() {
  const { result, result_info } = await api('?per_page=100')
  assert(Array.isArray(result) && result.length < 100 && (result_info?.total_count ?? result.length) === result.length)
  return result
}
async function clean() {
  const match = s => s.name === name || s.id === id
  const items = (await inventory()).filter(match)
  if (!items.length) return
  const [s] = items
  assert(items.length === 1 && s.name === name && validId(s.id) && (!id || id === s.id))
  await api('/' + s.id, 'DELETE')
  assert(!(await inventory()).some(match))
}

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

const before = await inventory()
assert(!stopped && before.length < 20 && before.every(s => s.name !== name))
console.error('Temporary stream', name)
try {
  const { result } = await api('', 'POST', { name, http: { enabled: false, authentication: true }, schema: { fields } })
  assert(result.name === name && validId(result.id))
  id = result.id
  const { result: stream } = await api('/' + id)
  assert(stream.name === name && stream.id === id && stream.http?.enabled === false)
  assert(fields.every(f => stream.schema?.fields.some(s => s.name === f.name && s.type === f.type)))
  await pause(5000)
  assert(!stopped)
  await withWorker({ account, token, script: outputFiles[0].text, cleanup: receipt.cleanup, settleMs: 30000,
    bindings: [{ type: 'pipelines', name: 'STREAM', stream: id }] }, run)
} catch (err) {
  receipt.failure = /^(Control |Worker )/.test(err.message) ? err.message : err.name
  process.exitCode = 1
} finally {
  for (let n = 0; ; n++) {
    try { await clean(); break }
    catch (err) { if (n === 5) throw err; await pause(1000 * (n+1)) }
  }
  receipt.cleanup.streamAbsent = true
  receipt.finished = new Date().toISOString()
  const file = 'climb-' + Date.now() + '.json'
  await writeFile(new URL(file, import.meta.url), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' })
  console.log(file, receipt.cleanup, receipt.failure ?? receipt.summary?.validation)
}
