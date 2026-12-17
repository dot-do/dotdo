// macOS-only local probe. Run from this directory. Never imports the projector.
import { Miniflare } from 'miniflare'
import { execFileSync } from 'node:child_process'
import { Agent, request } from 'node:http'
import { cpus, release, tmpdir, totalmem } from 'node:os'
import { mkdtempSync, readFileSync, rmSync, statfsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'

// A single SQLite DO per name. The UUID measures reuse of a JS instance, separately
// from the SQLite receipts that must survive a complete workerd process restart.
class Source {
  constructor(ctx) {
    this.token = crypto.randomUUID()
    this.ctx = ctx
    this.sql = ctx.storage.sql
    this.sql.exec('CREATE TABLE IF NOT EXISTS log (first INTEGER PRIMARY KEY, body TEXT);' +
      'CREATE TABLE IF NOT EXISTS docs (id INTEGER PRIMARY KEY, body TEXT)')
  }
  async fetch(request) {
    const { first, docs } = await request.json()
    if (docs.length) this.ctx.storage.transactionSync(() => {
      this.sql.exec('INSERT INTO log VALUES (?,?)', first, JSON.stringify(docs))
      docs.forEach((doc, i) => this.sql.exec('INSERT INTO docs VALUES (?,?)', first + i, doc))
    })
    const receipt = this.sql.exec('SELECT count(*) AS n, sum(id) AS checksum FROM docs').one()
    receipt.batches = this.sql.exec('SELECT count(*) AS n FROM log').one().n
    if (!docs.length) {
      receipt.docs = [...this.sql.exec('SELECT body FROM docs ORDER BY id')].map(r => r.body)
      receipt.log = [...this.sql.exec('SELECT body FROM log ORDER BY first')].map(r => JSON.parse(r.body))
    }
    return Response.json({ ...receipt, token: this.token, dbBytes: this.sql.databaseSize })
  }
}
const script = 'export ' + Source.toString() + `
  export default { fetch(request, env) {
    return env.SOURCES.getByName(new URL(request.url).pathname).fetch(request)
  } }`

const run = (cmd, ...args) => execFileSync(cmd, args, { encoding: 'utf8', timeout: 5000, maxBuffer: 16 << 20 }).trim()
const sys = key => run('sysctl', '-n', key)
const version = name => JSON.parse(readFileSync('node_modules/' + name + '/package.json')).version
const limits = { concurrency: 16, workerdMiB: 384, tempMiB: 1024, seconds: 60, maxKeys: 10000 }
const dispatch = process.argv.includes('--dispatch')
const report = {
  transport: dispatch ? 'mf.dispatchFetch' : 'loopback HTTP with keep-alive',
  date: new Date().toISOString(), host: { model: sys('hw.model'), cpu: cpus()[0].model,
    cores: cpus().length, ramGiB: totalmem() / 2 ** 30, darwin: release(), node: process.version,
    miniflare: version('miniflare'), workerd: version('workerd'),
    pressureLevel: +sys('kern.memorystatus_vm_pressure_level'), swap: sys('vm.swapusage') },
  limits, steps: [],
}
const round = n => Math.round(n * 100) / 100
const phases = ['first', 'append10', 'reopen']
const doc = (key, seq) => JSON.stringify({ key, seq, text: 'x'.repeat(64) })
const disk = dir => +run('du', '-sk', dir).split(/\s/)[0] / 1024
const children = () => run('ps', '-axo', 'pid=,ppid=,rss=,comm=').split('\n')
  .map(line => line.trim().split(/\s+/)).filter(([, ppid, , path]) =>
    +ppid === process.pid && path.endsWith('/workerd')).map(([pid]) => pid).join(',')
function openDatabases(pids) {
  const files = run('lsof', '-nP', '-a', '-p', pids, '-Ffn').split('\n')
  return { fds: files.filter(f => /^f\d/.test(f)).length,
    sqlite: new Set(files.filter(f => /^n.*\.sqlite$/.test(f))).size }
}

async function measure(keys, wave) {
  const dir = mkdtempSync(join(tmpdir(), 'local-do-count-'))
  const start = performance.now(), tokens = new Map()
  const step = { keys, wave, peakWorkerdMiB: 0, peakTempMiB: 0, opens: 0, errors: 0 }
  const data = Object.fromEntries(phases.map(name => [name, { latencies: [], elapsed: 0, reused: 0, dbBytes: 0 }]))
  let mf, pids, origin, agent
  function guard(sampleDisk = false) {
    const fs = statfsSync(dir)
    if (fs.bavail * fs.bsize < 10 * 2 ** 30) throw Error('low free disk')
    if (+sys('kern.memorystatus_vm_pressure_level') >= 4) throw Error('critical system memory pressure')
    if (sampleDisk) step.peakTempMiB = Math.max(step.peakTempMiB, round(disk(dir)))
    if (step.peakTempMiB >= limits.tempMiB) throw Error('temporary disk budget')
    if (performance.now() - start >= limits.seconds * 1000) throw Error('step time budget')
    if (pids) {
      const rss = run('ps', '-o', 'rss=', '-p', pids).split(/\s+/).reduce((s, n) => s + +n, 0)
      step.peakWorkerdMiB = Math.max(step.peakWorkerdMiB, round(rss / 1024))
      if (step.peakWorkerdMiB >= limits.workerdMiB) throw Error('workerd memory budget')
    }
  }
  async function activate() {
    guard()
    mf = new Miniflare({ host: '127.0.0.1', port: 0, cf: false, modules: true, script,
      compatibilityDate: '2026-07-01', durableObjectsPersist: dir,
      durableObjects: { SOURCES: { className: 'Source', useSQLite: true } } })
    origin = await mf.ready
    assert.equal(origin.hostname, '127.0.0.1')
    agent = new Agent({ keepAlive: true, maxSockets: limits.concurrency })
    pids = children()
    assert.ok(pids, 'cannot measure workerd')
    step.opens++
    guard()
  }
  async function close() {
    agent?.destroy()
    await mf.dispose()
    mf = pids = undefined
  }
  async function visit(key, body) {
    if (dispatch) {
      const response = await mf.dispatchFetch('http://localhost/' + key, { method: 'POST', body })
      if (!response.ok) throw Error((await response.text()).slice(0, 160))
      return response.json()
    }
    return new Promise((resolve, reject) => {
      const req = request(new URL('/' + key, origin), { method: 'POST', agent }, response => {
        let text = ''
        response.setEncoding('utf8').on('data', chunk => { text += chunk }).on('error', reject).on('end', () => {
          try {
            if (response.statusCode !== 200) throw Error(text.slice(0, 160))
            resolve(JSON.parse(text))
          } catch (err) { reject(err) }
        })
      })
      if (!req.reusedSocket) step.connections = (step.connections ?? 0) + 1
      req.on('error', reject).setTimeout(5000, () => req.destroy(Error('local request timeout'))).end(body)
    })
  }
  async function pass(name, low, high) {
    const sample = data[name]
    const first = name === 'first' ? 1 : 2, count = name === 'first' ? 1 : name === 'append10' ? 10 : 0
    const expected = first === 1 ? 1 : 11
    for (let offset = low; offset < high; offset += 250) {
      const end = Math.min(offset + 250, high)
      let next = offset, error
      const begin = performance.now()
      await Promise.all(Array.from({ length: limits.concurrency }, async () => {
        while (!error && next < end) {
          const key = next++
          try {
            const docs = Array.from({ length: count }, (_, i) => doc(key, first + i))
            const body = JSON.stringify({ first, docs })
            const sent = performance.now()
            const receipt = await visit(key, body)
            const latency = performance.now() - sent
            assert.equal(receipt.n, expected)
            assert.equal(receipt.checksum, expected * (expected + 1) / 2)
            assert.equal(receipt.batches, first)
            if (name === 'reopen') {
              const all = Array.from({ length: 11 }, (_, i) => doc(key, i + 1))
              assert.deepEqual(receipt.docs, all)
              assert.deepEqual(receipt.log, [all.slice(0, 1), all.slice(1)])
              assert.notEqual(receipt.token, tokens.get(key))
            }
            if (tokens.get(key) === receipt.token) sample.reused++
            tokens.set(key, receipt.token)
            sample.dbBytes += receipt.dbBytes
            sample.latencies.push(latency)
          } catch (e) {
            step.errors++
            error = e
          }
        }
      }))
      sample.elapsed += performance.now() - begin
      if (error) throw error
      guard(end === high || end % 1000 === 0)
    }
    if (low === 0) sample.afterFirstWave = openDatabases(pids)
  }
  try {
    for (const names of [['first', 'append10'], ['reopen']]) {
      for (let key = 0; key < keys; key += wave) {
        await activate()
        for (const name of names) await pass(name, key, Math.min(key + wave, keys))
        await close()
      }
      if (names[0] === 'first') step.persistedMiB = round(disk(dir))
    }
    guard(true)
  } catch (error) {
    step.stopped = [error.message, error.cause?.code].filter(Boolean).join(' ').slice(0, 200)
  } finally {
    if (mf) await close()
    rmSync(dir, { recursive: true, force: true })
  }
  for (const [name, { latencies, elapsed, ...rest }] of Object.entries(data)) {
    const n = latencies.length
    latencies.sort((a, b) => a - b)
    const p = value => round(latencies[Math.ceil(n * value) - 1])
    step[name] = { verified: n, ...rest, ...(n && { ms: round(elapsed), callsPerSec: Math.round(1000 * n / elapsed),
      p50ms: p(.50), p95ms: p(.95), p99ms: p(.99) }) }
  }
  step.wallSeconds = round((performance.now() - start) / 1000)
  return step
}

for (const keys of [10, 100, 1000, 10000]) {
  // The last decade measures total durable names using bounded activation windows.
  const step = await measure(keys, Math.min(keys, 1000))
  console.error(JSON.stringify(step))
  report.steps.push(step)
  writeFileSync('results/capacity.json', JSON.stringify(report, null, 2) + '\n')
  if (step.stopped) break
}
