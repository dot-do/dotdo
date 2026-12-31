import assert from 'node:assert/strict'

// Optional local calibration. Collect the SQLite cursor counters after consumption.
// The projection and its SQL are unchanged. Do not infer hosted CPU time from this.
async function sample(reverseEdges) {
  const { build } = await import('esbuild')
  const { Miniflare } = await import('miniflare')
  const { fixture } = await import('./fixture.mjs')
  const { normalizePolicy } = await import('./policy.mjs')
  const policy = normalizePolicy({ defaults: { reverseEdges }, reverse: { buckets: 2 } })
  const contents = `
    import { Projector } from './projector.mjs'
    import { syncReverse } from './reverse.mjs'
    export class Meter extends Projector {
      async fetch(request) {
        const cursors = [], sql = this.sql
        this.sql = { exec(...args) {
          const cursor = sql.exec(...args)
          cursors.push(cursor)
          return cursor
        } }
        const result = await super.fetch(request)
        this.sql = sql
        if (!result.ok) return result
        let read = 0, written = 0
        for (const c of cursors) { read += c.rowsRead; written += c.rowsWritten }
        return Response.json({ read, written, result: await result.json() })
      }
    }
    export default { async fetch(request, env) {
      if (new URL(request.url).pathname === '/index') {
        let heads = 0, ranges = 0, puts = 0
        const files = {
          get(...args) { args[1]?.range ? ranges++ : heads++; return env.FILES.get(...args) },
          put(...args) { puts++; return env.FILES.put(...args) },
        }
        const result = await syncReverse(files, env.POLICY, await request.json())
        return Response.json({ heads, ranges, puts, result })
      }
      return env.WRITERS.getByName('meter').fetch(request)
    } }
  `
  const bundle = await build({ stdin: { contents, resolveDir: import.meta.dirname },
    bundle: true, format: 'esm', write: false, target: 'es2022' })
  const mf = new Miniflare({ host: '127.0.0.1', port: 0, cf: false, modules: true, compatibilityDate: '2026-07-01',
    script: bundle.outputFiles[0].text, bindings: { BUCKETS: 1, POLICY: policy }, r2Buckets: ['FILES'],
    durableObjects: { WRITERS: { className: 'Meter', useSQLite: true } } })
  const ns = 'test.example/cost'
  async function post(path, value) {
    const reply = await mf.dispatchFetch('http://local.test/' + path, { method: 'POST', body: JSON.stringify(value) })
    const body = await reply.json()
    assert.ok(reply.ok, JSON.stringify(body))
    return body
  }
  let seq = 0
  const results = []
  try {
    for (const [length, withEdge, offset] of [[500, true, 0], [100, false, 0], [100, true, 0],
      [1, true, 100], [100, true, 101]]) {
      const rows = Array.from({ length }, (_, i) => fixture(ns, ++seq, { index: offset + i, withEdge }))
      const ingest = await post('ingest', rows)
      assert.equal(ingest.result.accepted, length)
      const publish = await post('publish', { ns, branch: 'main' })
      const record = { length, withEdge, offset, ingest, publish }
      if (reverseEdges === 'global') {
        record.reverse = await post('index', { scopes: [{ ns }] })
      }
      results.push(record)
    }
  } finally {
    await mf.dispose()
  }
  return results
}

if (process.argv[2] === '--sample') {
  console.log(JSON.stringify({ local: await sample('local'), global: await sample('global') }, null, 2))
  process.exit(0)
}

// Monthly steady-state scenario, with decimal GB. See COSTS.md for boundaries.
const M = 1e6, GB = 1e9, day = 86400, seconds = 30 * day
const knobs = {
  ratePerWriter: 100, sourcesPerWriter: 1, flushSeconds: 10, activeFraction: 1,
  maxDeltas: 4, compactRatio: 0.25, keys: 8192, baseBytes: 2770287, deltaOverhead: 3400,
  sqlWritesPerMutation: 9, sqlReadsPerMutation: 8, logBytes: 800, receiptBytes: 180,
  globalSqlWritesPerMutation: 7, globalSqlReadsPerMutation: 7, outgoingFraction: 0.96,
  inboxBytes: 800, inboxRetirementWrites: 2, gcMode: 'epoch-drop', epochMaxBatches: 64,
  reverseWorkerMs: 100, reverseBytesPerRow: 15, reverseDeltaOverhead: 1200,
  workingBytesPerWriter: 10e6, hotDays: 1, oldFileDays: 1, r2Price: 0.015,
  workerMs: 2, pointMs: 5, pointsPerMutation: 10, rangesPerDelta: 2, basePointBytes: 54869,
  pipelineBytes: 700, pipelineDays: 30, rollSeconds: 10, rollBytes: 100e6,
}
const sweep = process.argv[2] === '--sweep'
for (const [name, value] of Object.entries(JSON.parse(sweep ? '{}' : process.argv[2] ?? '{}'))) {
  assert.ok(Object.hasOwn(knobs, name), 'invalid input ' + name)
  if (name === 'gcMode') {
    assert.ok(value === 'epoch-drop' || value === 'delete', 'invalid gcMode')
  } else {
    assert.ok(Number.isFinite(value) && value >= 0, 'invalid input ' + name)
  }
  knobs[name] = value
}
const p = knobs
for (const key of ['keys', 'ratePerWriter', 'sourcesPerWriter', 'flushSeconds', 'epochMaxBatches']) {
  assert.ok(Number.isSafeInteger(p[key]) && p[key] >= 1, key)
}
assert.ok(p.keys <= 8192 && p.maxDeltas <= 32 && Number.isInteger(p.maxDeltas) && p.activeFraction <= 1)
assert.ok(p.compactRatio > 0 && p.compactRatio <= 1 && p.rollBytes && p.rollSeconds)
assert.ok(p.outgoingFraction > 0 && p.outgoingFraction <= 1)

// [included, unit size, price per unit, round excess up]. Apply once per account.
const rates = {
  workerRequests: [10*M, M, 0.30], workerCpuMs: [30*M, M, 0.02],
  doRequests: [M, M, 0.15, true], doGBSeconds: [400000, M, 12.50, true],
  sqlReads: [25000*M, M, 0.001, true], sqlWrites: [50*M, M, 1, true], sqlGB: [5, 1, 0.20, true],
  r2Writes: [M, M, 4.50, true], r2Reads: [10*M, M, 0.36, true], r2GB: [10, 1, p.r2Price, true],
  transformGB: [50, 1, 0.04], jsonSinkGB: [50, 1, 0.03],
}
function price(usage, mode = 'paid') {
  const usd = { plan: mode === 'paid' ? 5 : 0 }
  for (const [key, amount] of Object.entries(usage)) {
    assert.ok(amount >= 0 && Number.isFinite(amount), key)
    const [included, unit, rate, round] = rates[key]
    const units = Math.max(0, amount - (mode === 'paid' ? included : 0)) / unit
    usd[key] = rate * (mode === 'upper' || (round && mode === 'paid') ? Math.ceil(units) : units)
  }
  usd.total = Object.values(usd).reduce((a, b) => a + b, 0)
  return usd
}

// Round-robin updates of existing keys. Each refreshes one existing edge.
// The projector emits one docs and one rels file even on a fold or rebuild.
function cycle(changes, limit, baseBytes = p.baseBytes, rowsPerChange = 3) {
  const period = limit ? Math.ceil(p.keys * p.compactRatio / changes) : 1
  let files = 0, folds = 0, encoded = 0, reads = 0, bytes = 0, overlays = 0
  for (let i = 1; i <= period; i++) {
    const changed = Math.min(i * changes, p.keys)
    const full = i === period, fold = !full && files >= limit
    const n = full ? p.keys : fold ? changed : changes
    if (fold) folds++
    files = full ? 0 : fold ? 1 : files + 1
    overlays += files
    encoded += n
    bytes += full ? baseBytes : p.deltaOverhead + baseBytes * n / p.keys
    reads += rowsPerChange * ((limit ? changed : 0) + 2 * n)
  }
  return { period, folds, rewriteFactor: encoded / (period * changes), bytes: bytes / period,
    sqlReads: reads / period, extraFilesPerTable: overlays / period }
}

function scenario(rate, batch, limit, global = false) {
  const writers = Math.ceil(rate / p.ratePerWriter)
  const mutations = seconds * rate, publishes = writers * seconds / p.flushSeconds
  const changes = mutations / publishes
  assert.ok(Number.isInteger(changes) && changes <= p.keys, 'use an integral number of updates per flush ≤ keys')
  const owners = p.sourcesPerWriter
  const batches = publishes * (Math.floor(changes / (batch * owners)) * owners + Math.min(owners, changes % (batch * owners)))
  const baseBytes = p.baseBytes * (global ? p.outgoingFraction : 1)
  const sqlWrites = global ? p.globalSqlWritesPerMutation : p.sqlWritesPerMutation
  const sqlReads = global ? p.globalSqlReadsPerMutation : p.sqlReadsPerMutation
  const output = cycle(changes, limit, baseBytes, global ? 2 : 3)
  const parquetGB = output.bytes * publishes / GB
  const workerRequests = batches + 2 * publishes
  const usage = {
    workerRequests, workerCpuMs: workerRequests * p.workerMs,
    doRequests: 2 * batches + 2 * publishes,
    doGBSeconds: writers * (1 + owners) * 0.128 * seconds * p.activeFraction,
    sqlReads: sqlReads * mutations + 2 * batches + (output.sqlReads + owners + 6) * publishes,
    // Append and retire one source log row per batch and retire one seen receipt per change.
    sqlWrites: (sqlWrites + 1) * mutations + 2 * batches + 6 * publishes,
    sqlGB: (p.workingBytesPerWriter * writers + rate * day * p.hotDays * (p.logBytes + p.receiptBytes)) / GB,
    r2Writes: 3 * publishes, r2Reads: publishes,
    r2GB: parquetGB * p.oldFileDays / 30 + writers * (baseBytes * (1 + p.compactRatio) + 4096) / GB,
  }
  const paid = price(usage)
  const points = mutations * p.pointsPerMutation
  const getsPerPoint = 3 + p.rangesPerDelta * output.extraFilesPerTable
  const withPoints = price({ ...usage, workerRequests: workerRequests + points,
    workerCpuMs: usage.workerCpuMs + p.pointMs * points, r2Reads: usage.r2Reads + getsPerPoint * points })
  const archiveGB = mutations * p.pipelineBytes / GB
  const rollPuts = Math.ceil(Math.max(seconds / p.rollSeconds, archiveGB * GB / p.rollBytes))
  const withArchive = price({ ...usage, transformGB: archiveGB, jsonSinkGB: archiveGB,
    r2Writes: usage.r2Writes + rollPuts, r2GB: usage.r2GB + archiveGB * p.pipelineDays / 30 })
  const basePointGbps = points / seconds * p.basePointBytes * 8 / GB
  const sourceGB = p.logBytes * rate * day * p.hotDays / (writers * owners * GB)
  const projectorGB = (p.workingBytesPerWriter + p.receiptBytes * rate * day * p.hotDays / writers) / GB
  return {
    rate, writers, sources: writers * owners, batch, effectiveBatch: mutations / batches, limit, changes,
    mutations, publishes, batches, output, parquetGB, usage, paid, proratedNoAllowances: price(usage, 'linear').total,
    perMillionUSD: paid.total * M / mutations,
    points: { points, getsPerPoint, basePointGbps, extraUSD: withPoints.total - paid.total },
    capacity: { sourceGB, projectorGB, exceedsDO: Math.max(sourceGB, projectorGB) > 10,
      exceedsR2ReadDefault: basePointGbps > 100, exceedsPipelineDefault: archiveGB / seconds > 1 },
    archive: { archiveGB, rollPuts, extraUSD: withArchive.total - paid.total },
  }
}

const ranges = rows => 1 + Math.ceil(rows / 256) // footer and one GET per row group

// Packed has fixed publication thresholds, no changed-row index, and a second
// copy of each source batch. A rebuild reads both old bases and all old deltas.
// gcMode 'epoch-drop' uses DROP TABLE (0 billed GC rows) + no secondary index (2*B+F).
// gcMode 'delete' retains the legacy row-by-row DELETE + UNIQUE index model (6*B+F).
function packedSource(base, gcMode = p.gcMode) {
  const { changes, batches, mutations, publishes, writers, rate } = base
  const period = Math.min(5, Math.ceil(p.keys / (4 * changes)))
  const full = p.baseBytes * p.outgoingFraction
  const delta = p.deltaOverhead + full * changes / p.keys
  const parquetGB = (full + (period - 1) * delta) * publishes / period / GB
  const compactionGets = 2 * (ranges(p.keys) + (period - 1) * ranges(changes)) * publishes / period
  const sourceGB = base.capacity.sourceGB
  const projectorGB = p.inboxBytes * rate * day * p.hotDays / (writers * GB)
  const sqlWrites = gcMode === 'delete'
    ? (2 + 2 + p.inboxRetirementWrites) * batches + publishes
    : 2 * batches + publishes
  const usage = {
    ...base.usage,
    sqlReads: mutations + 7 * batches + 3 * publishes,
    sqlWrites,
    sqlGB: sourceGB * base.sources + projectorGB * writers,
    r2Reads: publishes + compactionGets,
    r2GB: parquetGB * p.oldFileDays / 30 + writers * (full * 1.25 + 4096) / GB,
  }
  return { limit: 4, output: { period }, usage, paid: price(usage), parquetGB,
    packed: { gcMode, period, compactionGets, sourceGB, projectorGB, exceedsDO: Math.max(sourceGB, projectorGB) > 10 } }
}

// One shared reverse head per pair of namespaces, two balanced target buckets.
// Model an aligned cycle. A source fold invalidates coverage just like a rebuild.
function globalScenario(base, packed = false, gcMode = p.gcMode) {
  const { rate, batch, changes, writers, mutations, publishes } = base
  const source = packed ? packedSource(base, gcMode) : scenario(rate, batch, base.limit, true)
  const { limit } = source
  const roots = Math.ceil(writers / 2), fanIn = writers / roots
  const buckets = 2, runs = publishes / fanIn, period = source.output.period
  let sourceDeltas = 0, reverseDeltas = 0, rebuilds = 0, rangeGets = 0, bytes = 0
  for (let i = 1; i <= period; i++) {
    const full = i === period, fold = !full && sourceDeltas >= limit
    sourceDeltas = full ? 0 : fold ? 1 : sourceDeltas + 1
    // On a fold the source republishes one overlay on the old base.
    rangeGets += fanIn * ((full || fold ? ranges(p.keys) : ranges(changes)) + (fold ? ranges(i * changes) : 0))
    if (full || fold) {
      rangeGets += buckets * (ranges(p.keys * fanIn / buckets) + reverseDeltas * ranges(changes * fanIn / buckets))
      bytes += p.keys * fanIn * p.reverseBytesPerRow
      reverseDeltas = 0
      rebuilds++
    } else {
      bytes += changes * fanIn * p.reverseBytesPerRow + buckets * p.reverseDeltaOverhead
      reverseDeltas++
    }
  }
  const parquetGB = bytes / period * runs / GB
  const reverse = {
    workerRequests: runs, workerCpuMs: runs * p.reverseWorkerMs,
    r2Writes: (buckets + 1) * runs, r2Reads: publishes + runs + rangeGets / period * runs,
    r2GB: parquetGB * p.oldFileDays / 30 + (writers * p.keys * p.reverseBytesPerRow * (packed ? 1.25 : 1 + p.compactRatio) + roots * 8192) / GB,
  }
  const usage = { ...source.usage }
  for (const [key, value] of Object.entries(reverse)) usage[key] += value
  const paid = price(usage)
  const reverseR2USD = ['r2Writes', 'r2Reads', 'r2GB'].reduce((sum, key) => sum + paid[key] - source.paid[key], 0)
  return {
    ...source.packed,
    roots, buckets, runs, rebuildsPerCycle: rebuilds, sourceParquetGB: source.parquetGB, reverseParquetGB: parquetGB,
    reverse, usage, paid, reverseR2USD, reverseIncrementUSD: paid.total - source.paid.total,
    savedVsLocalUSD: base.paid.total - paid.total, perMillionUSD: paid.total * M / mutations,
    proratedNoAllowances: price(usage, 'linear').total,
  }
}

// Hold aggregate rate and owner population fixed. A shorter hot log is
// explicitly a different recovery assumption. Keep it on a separate frontier.
if (sweep) {
  const trials = []
  for (const rate of [100, 1000, 10000, 100000, 1000000]) {
    for (const owners of [rate / 100, rate / 10, rate]) {
      for (const hours of [24, 4]) for (const period of [1, 2, 5, 10]) {
        const candidates = []
        for (const perWriter of [100, 200, 500]) for (const batch of [50, 100, 500]) {
          if (perWriter > rate) continue
          Object.assign(p, { hotDays: hours / 24, flushSeconds: period, ratePerWriter: perWriter,
            sourcesPerWriter: owners / (rate / perWriter) })
          const base = scenario(rate, batch, 4)
          assert.equal(base.sources, owners)
          const proposal = globalScenario(base, true)
          if (proposal.exceedsDO) continue
          candidates.push({ perWriter, writers: base.writers, batch, effectiveBatch: base.effectiveBatch,
            monthly: proposal.paid.total, perMillion: proposal.perMillionUSD, sqlWrites: proposal.usage.sqlWrites,
            r2Gets: proposal.usage.r2Reads, r2Puts: proposal.usage.r2Writes, inboxGB: proposal.projectorGB })
        }
        const reference = candidates.find(x => x.perWriter === 100 && x.batch === 100)
        candidates.sort((a, b) => a.monthly - b.monthly || a.batch - b.batch)
        const best = candidates[0]
        trials.push({ rate, owners, hours, period, feasible: candidates.length, referenceUSD: reference.monthly, best })
      }
    }
  }
  console.log(JSON.stringify({ description: 'Model only. Even loads, 100% active, 30 days. No hosted capacity inference.',
    trials }, (_, v) => typeof v === 'number' ? +v.toFixed(5) : v, 2))
} else {
// These are separate scenarios, not multiple allowances applied to one bill.
const cases = [1, 10, 100, 1000, 10000, 100000, 1000000].map(rate => {
  const base = scenario(rate, 100, p.maxDeltas)
  const control = scenario(rate, 100, 0)
  const batchUSD = [1, 10, 100, 500].map(batch => {
    const s = scenario(rate, batch, p.maxDeltas)
    return { batch, effectiveBatch: s.effectiveBatch, monthly: s.paid.total }
  })
  return { ...base, batchUSD, global: globalScenario(base),
    packed: globalScenario(base, true, p.gcMode),
    packedDelete: globalScenario(base, true, 'delete'),
    packedEpochDrop: globalScenario(base, true, 'epoch-drop'),
    control: { monthly: control.paid.total, parquetGB: control.parquetGB,
    sqlReads: control.usage.sqlReads, extraPointUSD: control.points.extraUSD } }
})

const smokeUsage = {
  workerRequests: 10000, workerCpuMs: 10000 * 10000, doRequests: 100000, doGBSeconds: 239 * 900 * 0.128,
  sqlWrites: 3*M, sqlReads: 100*M, sqlGB: 1, r2Writes: 10000, r2Reads: 10000, r2GB: 1,
}
const smoke = { usageCeilings: smokeUsage, paidOverageUSD: price(smokeUsage).total - 5,
  proratedNoAllowances: price(smokeUsage, 'linear').total, allBoundariesUSD: price(smokeUsage, 'upper') }
assert.equal(price({ doGBSeconds: 552960 }).doGBSeconds, 12.5)
assert.equal(price({ r2Writes: 2000001 }).r2Writes, 9)
assert.equal(price({ sqlWrites: 50*M }).sqlWrites, 0)
assert.ok(cases.every(s => s.output.rewriteFactor >= 1 && s.batchUSD[0].monthly >= s.paid.total))
console.log(JSON.stringify({ asOf: '2026-12-17', seconds, knobs, rates, smoke, cases },
  (_, value) => typeof value === 'number' ? +value.toFixed(5) : value, 2))
}
