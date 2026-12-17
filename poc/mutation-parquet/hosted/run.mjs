// Run only with explicit authorization. Nothing is deployed by npm test.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { setTimeout as pause } from 'node:timers/promises'
import { build } from 'esbuild'
import { normalizePolicy } from '../policy.mjs'
import { digest } from '../shared.mjs'
import { campaign, followup } from './trials.mjs'

const inline = process.argv[3] === '--inline'
const tune = inline || process.argv[3] === '--tune'
const packed = tune || process.argv[3] === '--packed'
const globalIndex = packed || process.argv[3] === '--global'
const buckets = packed ? 1 : 4
assert.deepEqual(process.argv.slice(2), globalIndex ? ['--semantics', process.argv[3]] : ['--semantics'], 'Expected --semantics [--global|--packed|--tune|--inline]')
process.chdir(import.meta.dirname)
const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', NO_COLOR: '1' }
for (const key of ['CF_API_TOKEN','CLOUDFLARE_API_TOKEN','CF_API_KEY','CLOUDFLARE_API_KEY','CF_ACCOUNT_ID','CLOUDFLARE_ACCOUNT_ID']) delete env[key]
function wrangler(...args) {
  try { return execFileSync('wrangler', args, { env, encoding: 'utf8', stdio: ['ignore','pipe','ignore'] }) }
  catch { throw Error('Wrangler authentication failed') }
}
const accounts = [...wrangler('whoami').matchAll(/^│\s*Semantics\.dev\s*│\s*([a-f0-9]{32})\s*│\s*$/gm)]
assert(accounts.length === 1, 'Expected exactly one Semantics.dev account')
const account = accounts[0][1]
assert(await digest(account) === '8646c1593d4c9231e9c550befb9fd152b955ea1ca153c63fb08a8e7ddb62ceff', 'Unexpected Semantics.dev account')
env.CLOUDFLARE_ACCOUNT_ID = account
function oauth() {
  try {
    const { token } = JSON.parse(wrangler('auth', 'token', '--json'))
    if (token) return token
  } catch {}
  throw Error('Missing Wrangler OAuth')
}
const token = oauth()
const name = 'pq-cdc-' + randomBytes(10).toString('hex')
const path = '/workers/scripts/' + name
const bucket = '/r2/buckets/' + name
const bearer = 'Bearer ' + randomBytes(32).toString('hex')
const policy = normalizePolicy({ defaults: { reverseEdges: globalIndex ? 'global' : 'local' } })
const entry = tune ? { entryPoints: ['tune.mjs'] } : packed ? { stdin: { resolveDir: process.cwd(), contents:
  "export { default, Source } from './worker.mjs'; export { Packed as Projector } from '../packed-projector.mjs'" } }
  : { entryPoints: ['worker.mjs'] }
const { outputFiles } = await build({ ...entry, absWorkingDir: import.meta.dirname, bundle: true, format: 'esm',
  write: false, target: 'es2022', minify: true })
const source = await readFile(packed ? '../packed-projector.mjs' : '../projector.mjs', 'utf8')
const results = { started: new Date().toISOString(), writer: packed ? 'Packed' : 'Projector', buckets, projectorSha256: await digest(source),
  countsAllRows: source.includes('count(*) AS totalRows'), bundleSha256: await digest(outputFiles[0].contents),
  policy, ...(tune && { mode: inline ? 'inline' : 'tune' }), runs: [], cleanup: {} }

async function api(route, method = 'GET', data, absentCode) {
  const headers = { authorization: 'Bearer ' + token }
  let body = data
  if (data && !(data instanceof FormData)) {
    headers['content-type'] = 'application/json'
    body = JSON.stringify(data)
  }
  const r = await fetch('https://api.cloudflare.com/client/v4/accounts/' + account + route,
    { method, headers, body, redirect: 'error', signal: AbortSignal.timeout(30000) })
  const reply = await r.json().catch(() => ({}))
  const code = reply.errors?.[0]?.code
  if (absentCode && r.status === 404 && code === absentCode) return null
  if (!r.ok || reply.success === false) throw Error(method + ' ' + route + ' status ' + r.status + ' code ' + code)
  return reply
}
async function classes() {
  const found = []
  for (let page = 1; page <= 10; page++) {
    const { result, result_info: info } = await api('/workers/durable_objects/namespaces?per_page=1000&page=' + page)
    found.push(...result.filter(x => x.script === name))
    if (page * info.per_page >= info.total_count) return found
  }
  throw Error('Incomplete namespace inventory')
}
const { subdomain } = (await api('/workers/subdomain')).result
assert.match(subdomain, /^[a-z0-9-]+$/)
const origin = 'https://' + name + '.' + subdomain + '.workers.dev'
const noScript = async () => await api(path + '/settings', 'GET', null, 10007) === null
const noBucket = async () => await api(bucket, 'GET', null, 10006) === null
assert(await noScript() && await noBucket() && !(await classes()).length, 'name collision')
const upload = new FormData()
const json = (name, value) => ({ name, type: 'json', json: value })
upload.set('metadata', JSON.stringify({
  main_module: 'index.mjs', compatibility_date: '2026-07-01', limits: { cpu_ms: 10000 },
  observability: { enabled: false },
  migrations: { new_tag: 'v1', steps: [{ new_sqlite_classes: ['Projector','Source'] }] },
  bindings: [
    { name: 'FILES', type: 'r2_bucket', bucket_name: name },
    { name: 'WRITERS', type: 'durable_object_namespace', class_name: 'Projector' },
    { name: 'SOURCES', type: 'durable_object_namespace', class_name: 'Source' },
    { name: 'AUTH_HASH', type: 'plain_text', text: await digest(bearer) },
    json('BUCKETS', buckets), json('POLICY', policy), json('EXPIRES', Date.now() + 900000),
    json('INLINE', inline),
  ],
}))
upload.set('index.mjs', new Blob([outputFiles[0].contents], { type: 'application/javascript+module' }), 'index.mjs')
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
async function retry(fn, attempts = 5) {
  for (let i = 1; ; i++) {
    try { return await fn() }
    catch (e) {
      if (i >= attempts) throw e
      await pause(Math.min(5000, 750 * 2 ** (i - 1)))
    }
  }
}
const cleanup = results.cleanup
let bucketCreated = false, scriptAttempted = false, ready = false
console.log('Temporary Semantics.dev names:', name)
try {
  await api('/r2/buckets', 'POST', { name, storage_class: 'Standard' })
  bucketCreated = true
  scriptAttempted = true
  await api(path, 'PUT', upload)
  await api(path + '/subdomain', 'POST', { enabled: true, previews_enabled: false })
  // A probe pair may be reachable before cold source placements have propagated.
  // The global-only run begins with 100 sources and has no earlier test cases.
  if (globalIndex) await pause(45000)
  await retry(async () => assert((await invoke('/ready')).ready), 10)
  ready = true
  results.unauthenticatedStatus = await invoke('/ready', true)
  assert.equal(results.unauthenticatedStatus, 403)
  const active = await classes()
  assert(active.length === 2 && active.every(x => x.use_sqlite), 'expected two SQLite classes')
  if (tune) {
    await campaign(invoke, results.runs, console.log, inline ? followup : undefined)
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
    if (ready) {
      const clear = await retry(() => invoke('/clear'), 2).catch(() => null)
      if (clear) cleanup.deletedObjects = clear.deleted
    }
    if (scriptAttempted) {
      await retry(async () => {
        if (!await noScript()) await api(path, 'DELETE', null, 10007)
        assert(await noScript())
      })
      cleanup.workerAbsent = true
    }
  } finally {
    if (bucketCreated) await retry(async () => {
      if (await noBucket()) return
      // Fallback when the Worker could not perform deletion. Only fixture keys qualify.
      const { result: keys } = await api(bucket + '/objects?limit=300')
      assert(keys.length < 300 && keys.every(x => /^(reverse\/(?:current|[A-H][0-3])\.json|heads\/[a-f0-9]{64}\.json|[a-f0-9]{64}\.parquet)$/.test(x.key)))
      for (const { key } of keys) await api(bucket + '/objects/' + key, 'DELETE')
      await api(bucket, 'DELETE')
      assert(await noBucket())
    })
    cleanup.bucketAbsent = await noBucket()
    await retry(async () => assert.equal((await classes()).length, 0))
    cleanup.classesAbsent = true
    console.log('Cleanup:', cleanup)
    results.requests = requests
    results.finished = new Date().toISOString()
    if (results.runs.length) await writeFile((tune ? results.mode + '-' : 'results-') + Date.now() + '.json', JSON.stringify(results, null, 2) + '\n', { flag: 'wx' })
  }
}
