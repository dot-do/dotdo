import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { Catalog } from './catalog.mjs'
import { fixture, idOf } from './fixture.mjs'
import { start } from './local.mjs'
import { rollup } from './mapreduce.mjs'
import { bucket } from './shared.mjs'

const ns = 'example.test/shared', branch = 'main', size = 8000, batch = 80
const verb = 'idx:Place.status', open = 'string:open', closed = 'string:closed'
const ms = n => +n.toFixed(2)
const sum = values => values.reduce((a, b) => a + b, 0)

function input(sources) {
  const obj = s => 'src-' + String(s).padStart(3, '0')
  const perSource = size / sources
  return Array.from({ length: sources }, (_, s) =>
    Array.from({ length: perSource }, (_, i) => {
      const n = s * perSource + i
      const row = fixture(ns, n + 1)
      // Every owner points to another owner. Also exercise two high-degree status vertices.
      const ref = obj((s + 1) % sources) + ':' + idOf(Math.floor(i / 16))
      const value = JSON.parse(row.data).status === 'open' ? open : closed
      return { ...row, obj: obj(s), id: obj(s) + ':' + idOf(i), seq: i + 1,
        rels: [{ verb: 'near', ref, deleted: 0 }, { verb, ref: value, deleted: 0 }] }
    }))
}

async function validate(catalog, pin, data) {
  const { peers } = catalog
  const rows = data.flat()
  const expected = rows.filter(r => JSON.parse(r.data).status === 'open')
  const ids = expected.map(r => r.id).sort()
  const filter = await catalog.query(pin, 'docs', { status: 'open' }, ['id'])
  assert.deepEqual(filter.rows.map(r => r.id).sort(), ids)
  const incoming = (id, verb, indexed) => catalog.query(pin, 'rels', { id, dir: 'in', verb }, ['ref'], indexed)
  const fanout = await incoming(open, verb, false)
  const routed = await incoming(open, verb, true)
  for (const query of [fanout, routed]) assert.deepEqual(query.rows.map(r => r.ref).sort(), ids)

  const sample = data[0][0]
  const out = await catalog.query(pin, 'rels', { id: sample.id, dir: 'out', verb: 'near' }, ['ref'])
  assert.deepEqual(out.rows, [{ ref: data[1][0].id }])
  const target = await catalog.query(pin, 'docs', { id: out.rows[0].ref }, ['data'])
  assert.deepEqual(target.rows, [{ data: data[1][0].data }])
  const back = await incoming(out.rows[0].ref, 'near', true)
  assert.deepEqual(back.rows.map(r => r.ref).sort(), data[0].slice(0, 16).map(r => r.id))

  // Every data process holds one R2 partition. A lane can dispatch to any mapper.
  const jobs = pin.parts.flatMap((p, lane) =>
    Object.values(p.docs).map(part => ({ ns, branch, lane, part })))
  const lane = task => peers[task.lane].map(task)
  const expectedSum = sum(expected.map(r => JSON.parse(r.data).count))
  const times = {}
  let aggregate
  for (const concurrency of new Set([1, peers.length])) {
    const runs = []
    for (let i = 0; i < 6; i++) {
      const t = performance.now()
      aggregate = await rollup(jobs, Array(concurrency).fill(lane), 'open')
      if (i) runs.push(performance.now() - t)
      assert.equal(aggregate.rows, ids.length)
      assert.equal(aggregate.sum, expectedSum)
    }
    times[concurrency] = ms(runs.sort((a, b) => a - b)[2])
  }
  return { hits: ids.length, filter: filter.stats, fanout: fanout.stats, routed: routed.stats,
    crossOwnerPoint: target.stats, reverseNear: back.stats, map: { ...aggregate, medianMsByConcurrency: times } }
}

async function changeStatus(catalog, pin, data, expected) {
  const { peers } = catalog
  const before = data[0][0]
  const source = peers[bucket(before.obj, peers.length)]
  const body = JSON.stringify({ ...JSON.parse(before.data), status: 'closed' })
  const row = { ...before, seq: data[0].length + 1, data: body,
    h: createHash('sha256').update(body + before.content).digest().readBigUInt64BE().toString(),
    rels: [{ verb, ref: open, deleted: 1 }, { verb, ref: closed, deleted: 0 }] }
  const startTime = performance.now()
  assert.equal((await source.produce([row])).accepted, 1)
  const [flush] = await source.flush()
  const staged = performance.now()
  expected[0][1]++
  const publication = await catalog.publish(expected, 'delta')
  const end = performance.now()
  const next = await catalog.pin()
  assert.equal(publication.shuffle.rows, 2)
  const rebuildStart = performance.now()
  const full = await catalog.publish(expected, 'full')
  const rebuildMs = ms(performance.now() - rebuildStart)
  const rebuilt = await catalog.pin()
  assert.equal(full.shuffle.rows, 2 * size + 1)
  for (const snapshot of [pin, next, rebuilt]) {
    const isOpen = snapshot === pin
    for (const id of [open, closed]) {
      const { rows } = await catalog.query(snapshot, 'rels', { id, verb, dir: 'in' }, ['ref'])
      assert.equal(rows.some(r => r.ref === row.id), id === open ? isOpen : !isOpen)
      const scan = await catalog.query(snapshot, 'docs', { status: id === open ? 'open' : 'closed' }, ['id'])
      assert.deepEqual(rows.map(r => r.ref).sort(), scan.rows.map(r => r.id).sort())
    }
    const { rows } = await catalog.query(snapshot, 'docs', { id: row.id }, ['status'])
    assert.deepEqual(rows, [{ status: isOpen ? 'open' : 'closed' }])
  }
  return { sourceFiles: flush.written, sourceBytes: flush.bytes, stageMs: ms(staged - startTime),
    delta: { ...publication, ms: ms(end - staged) }, full: { ...full, ms: rebuildMs } }
}

async function run(sources, writers) {
  console.error({ sources, writers })
  const peers = []
  const data = input(sources)
  const expected = data.map(rows => [rows[0].obj, rows.length])
  const route = s => bucket(s, writers)
  const loads = Array(writers).fill(0)
  for (const [obj, n] of expected) loads[route(obj)] += n
  const bytesIn = Buffer.byteLength(JSON.stringify(data))
  try {
    for (let i = 0; i < writers; i++) peers.push(await start({ buckets: 8 / writers, peers }))
    const catalog = new Catalog(peers, ns)
    const t = performance.now()
    await Promise.all(data.map(async rows => {
      const peer = peers[route(rows[0].obj)]
      for (let i = 0; i < rows.length; i += batch) {
        const { accepted } = await peer.produce(rows.slice(i, i + batch))
        assert.equal(accepted, batch)
      }
    }))
    const sent = performance.now()
    const flush = (await Promise.all(peers.map(p => p.flush()))).flat()
    assert.equal(flush.length, writers)
    for (const f of flush) assert(!f.gaps)
    const base = await catalog.publish(expected)
    const published = performance.now()
    const pin = await catalog.pin()
    assert.equal(sum(pin.parts.flatMap(p => Object.values(p.docs).map(d => d.rows))), size)
    assert.equal(sum(pin.parts.flatMap(p => Object.values(p.rels).map(d => d.rows))), size * 4)
    const result = { sources, writers, loads, bytesIn, intakeMs: ms(sent - t), flushAndCommitMs: ms(published - sent),
      totalMs: ms(published - t), bulkPerSec: Math.round(size * 1000 / (published - t)),
      files: sum(flush.map(f => f.written)), parquetBytes: sum(flush.map(f => f.bytes)), ...base }
    if (writers > 1) {
      const begin = performance.now()
      const extra = await catalog.publish(expected, 'full')
      const elapsed = performance.now() - begin
      result.reverse = { ...extra, additionalMs: ms(elapsed),
        combinedPerSec: Math.round(size * 1000 / (published - t + elapsed)) }
    }
    const current = await catalog.pin()
    result.queries = await validate(catalog, current, data)
    // Missing tail: a self-consistent shard head still cannot satisfy a higher source receipt.
    const ahead = structuredClone(expected)
    ahead[0][1]++
    await assert.rejects(catalog.publish(ahead), /incomplete source/)
    assert.deepEqual(await catalog.pin(), current)
    if (writers > 1) result.oneUpdate = await changeStatus(catalog, current, data, expected)
    return result
  } finally {
    await Promise.all(peers.map(p => p.close()))
  }
}

const scenarios = []
for (let trial = 1; trial <= 3; trial++) {
  for (const sources of [10, 100]) for (const writers of [1, 4]) {
    scenarios.push({ trial, ...await run(sources, writers) })
  }
}
console.log(JSON.stringify({ node: process.version, size, batch, scenarios }, null, 2))
