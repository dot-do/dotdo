import assert from 'node:assert/strict'
import { fixture } from './fixture.mjs'
import { start } from './local.mjs'
import { bucket } from './shared.mjs'

const concurrency = 8, width = 256, buckets = 1
const sum = values => values.reduce((a, b) => a + b, 0)
const ms = value => Math.round(value * 100) / 100
const rate = (rows, elapsed) => Math.round(1000 * rows / elapsed)

// Interleave per-namespace batches in proportion to their share of traffic.
// The client prepares and sizes the wire payloads outside the timed section.
function prepare(routes, batch, round) {
  const jobs = []
  for (const { ns, count, writer } of routes) {
    for (let start = 0; start < count; start += batch) {
      const rows = Array.from({ length: batch }, (_, j) =>
        fixture(ns, round * count + start + j + 1, { index: start + j, width }))
      jobs.push({ writer, rows, fraction: (start + batch / 2) / count })
    }
  }
  jobs.sort((a, b) => a.fraction - b.fraction)
  return { jobs, mutationBytes: sum(jobs.map(j => Buffer.byteLength(JSON.stringify(j.rows)))) }
}

async function verify(app, { ns, count }, round) {
  const head = await app.pin(ns)
  const index = [0, Math.floor(count / 2), count - 1, 255 % count][round]
  const sample = fixture(ns, round * count + index + 1, { index, width })
  const high = count * (round + 1)
  assert.deepEqual(head.streams, [{ obj: sample.obj, gen: sample.gen, high, received: high }])
  assert.equal(sum(Object.values(head.docs).map(p => p.rows)), count)
  assert.equal(sum(Object.values(head.rels).map(p => p.rows)), count * 2)
  const { rows } = await app.read({ ns, where: { id: sample.id } })
  assert.equal(rows.length, 1)
  for (const field of ['ns', 'id', 'gen', 'seq', 'data', 'content', 'h']) assert.equal(rows[0][field], sample[field])
  const [{ verb, ref: target }] = sample.rels
  for (const [dir, id, ref] of [['out', sample.id, target], ['in', target, sample.id]]) {
    const result = await app.read({ ns, table: 'rels', where: { id, dir, verb, ref } })
    assert.equal(result.rows.length, 1)
    assert.equal(result.rows[0].seq, sample.seq)
  }
}

async function run(batch, writers, skew = false) {
  const counts = skew ? [6400, 400, 200, 200, 200, 200, 200, 200] : Array(8).fill(batch === 1 ? 100 : 1000)
  const routes = counts.map((count, i) => {
    const ns = 'tenant-' + i
    return { ns, count, writer: bucket(ns, writers) }
  })
  const load = Array(writers).fill(0)
  for (const { count, writer } of routes) {
    assert.equal(count % batch, 0)
    load[writer] += count
  }
  const mutations = sum(counts)
  if (!skew) assert.ok(load.every(n => n === mutations / writers))
  const apps = [], rounds = []
  let intakeTotal = 0, elapsedTotal = 0
  console.error(`batch=${batch} writers=${writers} mutations/writer=${load}`)
  try {
    // Each process owns one SQLite DO and its own local R2 partition.
    for (let i = 0; i < writers; i++) apps.push(await start({ shards: 1, buckets }))
    for (let round = 0; round < 4; round++) {
      const { jobs, mutationBytes } = prepare(routes, batch, round)
      let next = 0, accepted = 0
      const startTime = performance.now()
      await Promise.all(Array.from({ length: concurrency }, async () => {
        while (next < jobs.length) {
          const { writer, rows } = jobs[next++]
          const n = await apps[writer].ingest(rows)
          assert.equal(n, rows.length)
          accepted += n
        }
      }))
      const ingested = performance.now()
      const published = (await Promise.all(apps.map(app => app.flush()))).flat()
      const end = performance.now()
      const intake = ingested - startTime, elapsed = end - startTime
      if (round > 0) {
        intakeTotal += intake
        elapsedTotal += elapsed
      }
      assert.equal(accepted, mutations)
      assert.deepEqual(published.map(p => p.ns).sort(), routes.map(r => r.ns).sort())
      for (const p of published) assert.equal(p.gaps, undefined)
      const sqliteBytes = (await Promise.all(apps.map(app => app.sizes()))).flat()
      for (const route of routes) await verify(apps[route.writer], route, round)
      rounds.push({
        round, accepted, requests: jobs.length, mutationBytes, sqliteBytes,
        parquetBytes: sum(published.map(p => p.bytes)), parquetPuts: sum(published.map(p => p.written)),
        headPuts: published.length, intakeMs: ms(intake), flushMs: ms(end - ingested), totalMs: ms(elapsed),
        intakePerSec: rate(mutations, intake), publishedPerSec: rate(mutations, elapsed),
      })
    }
  } finally {
    await Promise.all(apps.map(app => app.close()))
  }
  return {
    batch, writers, skew, counts, mutationsPerWriter: load, docs: mutations, directedRels: mutations * 2,
    updates: { intakePerSec: rate(3 * mutations, intakeTotal), publishedPerSec: rate(3 * mutations, elapsedTotal) },
    rounds,
  }
}

const scenarios = []
for (const args of [[1, 1], [100, 1], [500, 1], [100, 4], [100, 1, true], [100, 4, true]]) {
  scenarios.push(await run(...args))
}
console.log(JSON.stringify({
  node: process.version, concurrency, width, buckets,
  timing: 'Round 0 inserts and warms. Updates aggregate rounds 1–3 on the same keys. Validation excluded.',
  scenarios,
}, null, 2))
