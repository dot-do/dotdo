import assert from 'node:assert/strict'
import { cpus } from 'node:os'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { parquetMetadataAsync, parquetReadObjects } from 'hyparquet'
import { Miniflare } from 'miniflare'
import { fixture } from '../fixture.mjs'
import { validate } from '../projector.mjs'
import { digest } from '../shared.mjs'
import { limits } from './worker.mjs'

const resolveDir = dirname(fileURLToPath(import.meta.url))
async function bundle(contents) {
  const options = { stdin: { contents, resolveDir }, bundle: true, minify: true, write: false, format: 'esm', target: 'es2022' }
  return (await build(options)).outputFiles[0].text
}
const script = await bundle('export { default, Sorter } from "./worker.mjs"')
const owners = 100
const owner = i => 's' + String(i).padStart(3, '0')
const ns = 'sort.example'
const total = values => values.reduce((sum, value) => sum + value, 0)
const target = 'https://schema.org.ai/Dataset'
const ms = n => +n.toFixed(2)

// Each owner has 80% new IDs, then 10% edits followed by the same IDs
// updated in a new generation. A deterministic permutation crosses input pages.
function data(count) {
  const width = count / owners
  return Array.from({ length: count }, (_, index) => {
    const n = index * 3571 % count
    const obj = owner(Math.floor(n / width))
    const i = n % width, base = width * 0.8, second = width * 0.9
    const gen = i >= second ? 2 : 1, seq = i - (gen === 2 ? second : 0) + 1
    const key = i < base ? i : i - (gen === 2 ? second : base)
    const deleted = Number(gen === 2 && key % 3 === 0)
    const row = fixture(ns + '/' + obj, i + 1, { index: key, width: 224 })
    const rels = [{ verb: 'type', ref: target, deleted: Number(i >= base && (gen === 1 || deleted)) }]
    if (gen === 2 && key % 3 === 1) rels.length = 0
    if (i >= base) rels.push({ verb: 'near', ref: 'place-' + key, deleted })
    return { ...row, ns, obj, id: obj + ':' + row.id, gen, seq, deleted, rels }
  })
}

// Independent latest-by-key oracle. No ordering assumptions about input.
function oracle(input) {
  const docs = new Map(), rels = new Map()
  function win(table, key, row) {
    const old = table.get(key)
    if (!old || old.gen < row.gen || (old.gen === row.gen && old.seq < row.seq)) table.set(key, row)
  }
  for (const item of input) {
    const { edges, ...row } = validate(item)
    const { ns, branch, id, type, gen, seq } = row
    win(docs, id, row)
    for (const [verb, ref, deleted] of edges) {
      win(rels, [id, verb, ref].join('\0'), { ns, branch, id, dir: 'out', verb, ref, type, gen, seq, deleted })
    }
  }
  const sorted = map => [...map.keys()].sort().map(k => map.get(k))
  return { docs: sorted(docs), rels: sorted(rels) }
}

async function verify(lanes, replies, expected) {
  const files = []
  for (const table of ['docs', 'rels']) {
    let position = 0
    for (const [i, reply] of replies.entries()) {
      for (const part of reply.parts[table]) {
        const file = await (await lanes[i].files.get(part.name)).arrayBuffer()
        assert.equal(file.byteLength, part.size)
        assert.equal(await digest(file) + '.parquet', part.name)
        const metadata = await parquetMetadataAsync(file)
        assert.ok(metadata.row_groups.every(g => g.columns.every(c => c.meta_data.codec === 'SNAPPY')))
        const rows = await parquetReadObjects({ file, metadata })
        assert.ok(rows.length <= limits.segment && rows.length === part.rows)
        assert.ok(rows.every(row => row.id >= lanes[i].low && row.id < lanes[i].high))
        assert.deepEqual(rows, expected[table].slice(position, position + rows.length))
        files.push(part.name)
        position += rows.length
      }
    }
    assert.equal(position, expected[table].length)
  }
  return files
}

async function lane(i, count, input, extra = {}) {
  const low = owner(i * owners / count), high = owner((i + 1) * owners / count)
  const mf = new Miniflare({
    script: extra.script ?? script, modules: true, host: '127.0.0.1', port: 0, cf: false, compatibilityDate: '2026-07-01',
    bindings: { LOW: low, HIGH: high, ...extra.bindings }, r2Buckets: ['FILES'],
    durableObjects: { SORTERS: { className: 'Sorter', useSQLite: true }, ...extra.durableObjects },
  })
  const call = async (mode, data) => {
    const res = await mf.dispatchFetch('http://sort.local/' + mode, { method: 'POST', body: JSON.stringify(data) })
    if (!res.ok) throw Error(await res.text())
    return res.json()
  }
  try {
    const rows = input.filter(r => low <= r.obj && r.obj < high)
    await assert.rejects(call('stage', [{ ...rows[0], id: high + ':x' }]), /wrong owner/)
    await assert.rejects(call('stage', [{ ...rows[0], obj: high, id: high + ':x' }]), /wrong owner/)
    for (let k = 0; k < rows.length; k += limits.input) {
      const batch = rows.slice(k, k + limits.input)
      assert.equal(await call('stage', batch), batch.length)
    }
    return { low, high, files: await mf.getR2Bucket('FILES'), run: call, close: () => mf.dispose() }
  } catch (err) {
    await mf.dispose()
    throw err
  }
}

function summarize(mode, replies, times, count) {
  const parts = replies.flatMap(r => [...r.parts.docs, ...r.parts.rels])
  const sum = key => total(replies.map(r => r.stats[key]))
  const peak = key => Math.max(...replies.map(r => r.stats[key]))
  const bytes = total(parts.map(part => part.size))
  const medianMs = times.toSorted((a, b) => a - b)[1]
  const input = sum('inputBytes'), extra = sum('spillBytes') + sum('readBytes')
  assert.equal(sum('spillBytes'), sum('readBytes'))
  assert.equal(sum('spillPages'), sum('readPages'))
  assert.ok(mode === 'whole' || peak('peakInputRows') <= Math.max(limits.input, limits.fanIn * limits.page) + limits.page)
  return {
    mode, ms: times, medianMs, mutationsPerSec: Math.round(1000 * count / medianMs),
    maxPerLane: { inputSlots: peak('peakInputRows'), rowSlots: peak('peakRowSlots'),
      segmentBytes: peak('maxSegmentBytes'), scratchBytes: peak('peakScratchBytes'), mergePasses: peak('passes') },
    totalPeakSlotsUpperBound: sum('peakRowSlots'),
    io: { inboxPages: sum('inputPages'), inboxBytes: input, spillPages: sum('spillPages'), spillBytes: sum('spillBytes'),
      rereadPages: sum('readPages'), rereadBytes: sum('readBytes'), spillSqlWrites: sum('spillSqlWrites'),
      parquetPuts: parts.length, parquetBytes: bytes, logicalIoRatio: +((input + extra + bytes) / (input + bytes)).toFixed(2) },
  }
}

async function trial(input, expected, count) {
  const lanes = []
  try {
    for (let i = 0; i < count; i++) lanes.push(await lane(i, count, input))
    const samples = { whole: [], merge: [] }
    const result = {}
    let manifest
    for (let round = 0; round < 4; round++) {
      for (const mode of round % 2 ? ['merge', 'whole'] : ['whole', 'merge']) {
        const start = performance.now()
        const replies = await Promise.all(lanes.map(lane => lane.run(mode)))
        const elapsed = ms(performance.now() - start)
        if (round) samples[mode].push(elapsed)
        const names = replies.flatMap(r => [...r.parts.docs, ...r.parts.rels].map(p => p.name))
        if (manifest) assert.deepEqual(names, manifest)
        else manifest = names
        if (round === 3) {
          await verify(lanes, replies, expected)
          result[mode] = summarize(mode, replies, samples[mode], input.length)
        }
      }
    }
    return { lanes: count, ...result }
  } finally {
    await Promise.all(lanes.map(lane => lane.close()))
  }
}

export { bundle, owner, owners, data, oracle, verify, lane }

if (import.meta.main) {
  const trials = []
  for (const count of [5000, 20000]) {
    const input = data(count), expected = oracle(input)
    const tombstones = rows => rows.filter(r => r.deleted).length
    const rowLengths = input.map(r => Buffer.byteLength(JSON.stringify(r)))
    const results = []
    for (const lanes of [1, 4]) {
      console.error('Sorting', count, 'mutations in', lanes, 'local workerd processes')
      results.push(await trial(input, expected, lanes))
    }
    trials.push({ count, owners, mutationBytes: { min: Math.min(...rowLengths), mean: ms(total(rowLengths) / count), max: Math.max(...rowLengths) },
      docs: expected.docs.length, rels: expected.rels.length,
      deletedDocs: tombstones(expected.docs), deletedRels: tombstones(expected.rels), results })
  }
  console.log(JSON.stringify({
    node: process.version, cpu: cpus()[0].model, runtime: 'Local Miniflare with one SQLite DO and one R2 partition per workerd process',
    timing: 'Staged immutable inbox to all Snappy Parquet PUTs. One warm-up per mode, three timed runs. Excludes staging and verification.',
    checks: 'Owner and lane rejections, identical hashes across modes and rounds, ordered full decode, winning fields, tombstones, Snappy codec.',
    encodeOnlyMinifiedBytes: Buffer.byteLength(await bundle('export { encode } from "../projector.mjs"')),
    limits, trials,
  }, null, 2))
}
