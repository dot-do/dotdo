// Local storage control. Copy the bytes under fresh keys, without new manifests or branch rewriting.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { start } from '../local.mjs'
import { fixture, idOf } from '../fixture.mjs'
import { History } from './history.mjs'

const ns = 'fork.example', rows = 4096, trials = 50
const persist = await mkdtemp(join(tmpdir(), 'branch-bench-'))
const config = { persist, buckets: 4, policy: { defaults: { reverseEdges: false } } }
const sum = (list, field) => list.reduce((n, x) => n + x[field], 0)
const round = n => +n.toFixed(2)
const label = n => 'trial/' + String(n).padStart(2,'0')
function meter(files) {
  const reads = [], writes = [], times = []
  return {
    async get(...args) {
      const file = await files.get(...args)
      reads.push({ key: args[0], size: file.size })
      return file
    },
    async put(...args) {
      const file = await files.put(...args)
      writes.push({ key: args[0], size: file.size })
      return file
    },
    async time(fn) {
      const start = performance.now()
      await fn()
      times.push(performance.now() - start)
    },
    report() {
      times.sort((a,b) => a-b)
      return { gets: reads.length, readBytes: sum(reads, 'size'), puts: writes.length,
        writtenBytes: sum(writes, 'size'), parquetPuts: writes.filter(o => o.key.endsWith('.parquet')).length,
        ms: { total: round(times.reduce((a,b)=>a+b,0)), p50: round(times[24]), p95: round(times[47]) } }
    }
  }
}

let app
try {
  app = await start(config)
  for (let i=0; i<rows; i+=100)
    await app.ingest(Array.from({ length: Math.min(100, rows-i) }, (_,j) => fixture(ns, i+j+1)))
  const [published] = await app.flush()
  const pin = await app.pin(ns)
  const docs = Object.values(pin.docs), rels = Object.values(pin.rels), parts = [...docs, ...rels]
  assert.equal(sum(docs,'rows'), rows)
  assert.equal(sum(rels,'rows'), rows)
  assert.equal(sum(parts,'size'), published.bytes)
  const history = new History(app, ns), root = await history.capture()
  const refs = meter(app.files), copies = meter(app.files)
  const measured = new History({ files: refs }, ns)
  for (let i=0; i<trials; i++) {
    const fork = () => refs.time(() => measured.fork(label(i), root, { variant: true }))
    const copy = () => copies.time(async () => {
      for (const p of parts) {
        const source = await copies.get(p.name)
        const target = await copies.put('copies/' + i + '/' + p.name, await source.arrayBuffer(),
          { onlyIf: { etagDoesNotMatch: '*' } })
        assert.equal(target.etag, p.etag)
      }
    })
    // Alternate order, one call at a time, against the same local persistent bucket.
    for (const run of i % 2 ? [copy, fork] : [fork, copy]) await run()
  }
  const forks = refs.report(), physicalCopies = copies.report()
  assert.equal(forks.gets, trials)
  assert.equal(forks.puts, trials)
  assert.equal(forks.parquetPuts, 0)
  assert.equal(physicalCopies.writtenBytes, published.bytes * trials)
  const listing = await app.files.list()
  assert(!listing.truncated)
  const files = listing.objects.filter(o => !o.key.startsWith('copies/') && o.key.endsWith('.parquet'))
  assert.deepEqual(files.map(o => o.key).sort(), parts.map(p => p.name).sort())
  assert.equal(sum(listing.objects.filter(o => o.key.startsWith('copies/')), 'size'), physicalCopies.writtenBytes)
  const frozen = await history.get(root, idOf(0))
  assert.equal(frozen.data.revision, 1)
  const untouched = await history.get(root, idOf(rows-1)), edits = []
  for (const i of [0,1]) {
    const value = { ...frozen, data: { ...frozen.data, tag: label(i) }, rels: [{ verb:'near', ref:idOf(10+i) }] }
    const commit = await history.edit(label(i), root, [{ id:idOf(0), value }])
    assert.deepEqual(await history.get(commit, idOf(0)), value)
    edits.push({ commit, value })
  }
  await app.close()
  app = await start(config)
  const reopened = new History(app, ns)
  assert.deepEqual(await app.pin(ns), pin)
  assert.deepEqual(await reopened.get(root, idOf(0)), frozen)
  for (let i=0; i<trials; i++) {
    const { commit, kind } = await reopened.ref(label(i))
    assert.equal(kind, 'variant')
    assert.equal(commit, edits[i]?.commit ?? root)
    if (i<3) {
      assert.deepEqual(await reopened.get(commit, idOf(0)), edits[i]?.value ?? frozen)
      assert.deepEqual(await reopened.get(commit, idOf(rows-1)), untouched)
    }
  }
  console.log(JSON.stringify({ runtime: 'local persistent Miniflare', node: process.version,
    base: { docs:rows, outgoingRels:rows, buckets:config.buckets, files:parts.length,
      docsBytes:sum(docs,'size'), relsBytes:sum(rels,'size'), parquetBytes:published.bytes },
    trials, forks, physicalCopies, writeByteRatio: round(physicalCopies.writtenBytes / forks.writtenBytes),
    verified: ['zero fork data copies', 'byte-identical controls by ETag', 'base pin and all refs after restart',
      'divergent document and edge edits, original point and fallback points after restart'] }, null, 2))
} finally {
  await app?.close()
  await rm(persist, { recursive: true, force: true })
}
