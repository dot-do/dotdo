// Run only with explicit authorization. Nothing is deployed by npm test.
import assert from 'node:assert/strict'
import { accountApi, temporaryBucket } from './temporary-bucket.mjs'
import { retry, temporaryWorker } from './temporary-worker.mjs'
import { session } from '../transport/pipeline-session.mjs'
import { randomBytes } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { setTimeout as pause } from 'node:timers/promises'
import { buildWorker } from '../build.mjs'
import { normalizePolicy } from '../policy.mjs'
import { digest } from '../shared.mjs'
import { campaign, fixtureKeys, followup, trials } from './trials.mjs'

const inline = process.argv[3] === '--inline'
const tune = inline || process.argv[3] === '--tune'
const selected = inline ? followup : tune ? trials : undefined
const packed = tune || process.argv[3] === '--packed'
const globalIndex = packed || process.argv[3] === '--global'
const buckets = packed ? 1 : 4
assert.deepEqual(process.argv.slice(2), globalIndex ? ['--semantics', process.argv[3]] : ['--semantics'], 'Expected --semantics [--global|--packed|--tune|--inline]')
const { account, token } = await session()
const name = 'pq-cdc-' + randomBytes(10).toString('hex')
const worker = await temporaryWorker({ account, token, name })
const { bearer, origin, namespaces } = worker
const policy = normalizePolicy({ defaults: { reverseEdges: globalIndex ? 'global' : 'local' } })
const entry = tune ? 'tune.mjs' : packed ? 'packed-worker.mjs' : 'worker.mjs'
const script = await buildWorker(import.meta.dirname, entry, { minify: true })
const source = await readFile(new URL(packed ? '../packed-projector.mjs' : '../projector.mjs', import.meta.url))
const results = { started: new Date().toISOString(), writer: packed ? 'Packed' : 'Projector', buckets,
  projectorSha256: await digest(source), bundleSha256: await digest(script),
  policy, ...(tune && { mode: inline ? 'inline' : 'tune' }), runs: [], cleanup: {} }

const bucket = await temporaryBucket(accountApi({ account, token }), name)
assert(!(await namespaces()).length, 'name collision')
const json = (name, value) => ({ name, type: 'json', json: value })
const bindings = [
  { name: 'FILES', type: 'r2_bucket', bucket_name: name },
  { name: 'WRITERS', type: 'durable_object_namespace', class_name: 'Projector' },
  { name: 'SOURCES', type: 'durable_object_namespace', class_name: 'Source' },
  json('BUCKETS', buckets), json('POLICY', policy), json('INLINE', inline),
]
let requests = 0
async function invoke(route, anonymous = false) {
  assert(++requests <= (tune ? 250 : 50), 'request cap')
  const start = Date.now()
  const response = await fetch(origin + route, { method: 'POST', redirect: 'error',
    signal: AbortSignal.timeout(90000), headers: anonymous ? {} : { authorization: bearer } })
  if (anonymous) return response.status
  const data = await response.json().catch(() => ({}))
  if (!response.ok || !Object.keys(data).length) throw Error(route + ' HTTP ' + response.status + ' ' + (data.error || ''))
  return { ...data, clientMsIncludingVerification: Date.now() - start }
}
const cleanup = results.cleanup
let ready = false
console.log('Temporary Semantics.dev names:', name)
try {
  await bucket.create()
  await worker.deploy({ script, bindings, expires: Date.now() + 900000 })
  // A probe pair may be reachable before cold source placements have propagated.
  // The global-only run begins with 100 sources and has no earlier test cases.
  if (globalIndex) await pause(45000)
  await retry(async () => assert((await invoke('/ready')).ready), 10)
  ready = true
  results.unauthenticatedStatus = await invoke('/ready', true)
  assert.equal(results.unauthenticatedStatus, 403)
  const active = await namespaces()
  assert(active.length === 2 && active.every(x => x.use_sqlite), 'expected two SQLite classes')
  if (tune) {
    await campaign(invoke, results.runs, console.log, selected)
  } else for (const sources of globalIndex ? [100] : [1, 10, 100]) for (const writers of globalIndex ? [4] : [1, 4]) {
    const route = '/' + sources + '/' + writers
    const initial = await invoke('/load' + route)
    const entry = { sources, writers, initial }
    results.runs.push(entry)
    console.log(route, initial.totalMs, 'ms through publication,', initial.publishedPerSec, 'mutations/s')
    await pause(1300)
    entry.edit = await invoke('/edit' + route)
  }
} finally {
  try {
    if (ready && await worker.owned().catch(() => false)) {
      const clear = await retry(() => invoke('/clear'), 2).catch(() => null)
      if (clear) cleanup.deletedObjects = clear.deleted
    }
    await worker.remove(cleanup)
  } finally {
    await bucket.remove(cleanup, objects => fixtureKeys(objects, selected))
    await retry(async () => assert.equal((await namespaces()).length, 0))
    cleanup.classesAbsent = true
    console.log('Cleanup:', cleanup)
    results.requests = requests
    results.finished = new Date().toISOString()
    if (results.runs.length) {
      const file = (tune ? results.mode + '-' : 'results-') + Date.now() + '.json'
      await writeFile(new URL(file, import.meta.url), JSON.stringify(results, null, 2) + '\n', { flag: 'wx' })
    }
  }
}
