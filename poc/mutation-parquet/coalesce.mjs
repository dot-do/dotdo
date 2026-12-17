import assert from 'node:assert/strict'
import { fixture } from './fixture.mjs'
import { start } from './local.mjs'
import { backlinks } from './reverse.mjs'

// Match the hosted global run's edge distribution. A local projector receives
// each batch directly. Only the read path is measured.
const target = 'https://schema.org.ai/Dataset'
const sources = Array.from({ length: 4 }, (_, i) => 'bench.invalid/100-4/' + i)
const docs = Array.from({ length: 5000 }, (_, i) => {
  const stream = Math.floor(i / 50), obj = 's' + stream
  return { ...fixture(sources[stream % 4], i % 50 + 1, { index: i }), obj, id: obj + ':' + i,
    rels: [{ verb: 'near', ref: target, deleted: 0 }] }
})
const app = await start({ shards: 4, buckets: 4, policy: { defaults: { reverseEdges: 'global' } } })

// Independently count R2 calls on a second pass and match the Worker's stats.
async function measure(query, expectedRows) {
  const result = await app.backlinks(query)
  const { rows, stats } = result
  assert.deepEqual(rows, expectedRows)
  let gets = 0, bytes = 0, ranges = 0, wholeFiles = 0
  const files = { async get(name, opts) {
    const file = await app.files.get(name, opts)
    gets++
    if (!opts?.range) {
      bytes += file.size
      return file
    }
    ranges++
    assert.equal(opts.onlyIf.etagMatches, file.etag)
    if (opts.range.offset === 0 && opts.range.length === file.size) wholeFiles++
    // Count the actual bytes and return the same buffer to the reader.
    const body = await file.arrayBuffer()
    bytes += body.byteLength
    return { size: file.size, etag: file.etag, range: file.range, arrayBuffer: () => body }
  } }
  assert.deepEqual(await backlinks(files, query), result)
  assert.equal(ranges, stats.ranges)
  assert.equal(gets, stats.sourceHeads + 1 + stats.ranges)
  assert.equal(bytes, stats.sourceHeadBytes + stats.reverseHeadBytes + stats.bytes)
  assert.equal(wholeFiles, query.coalesce ? stats.files - stats.pendingFiles : 0)
  return { rows: rows.length, gets, bytes, wholeFiles, stats }
}

async function compare(scopes, deleted = false, verb = 'near') {
  const q = { target, sources: scopes, verb }
  const expected = verb !== 'near' ? [] : docs.slice(Number(deleted)).filter(d => scopes.includes(d.ns))
    .map(({ ns, branch, id, type, gen, seq }) => ({ ns, branch, id: target, dir: 'in', verb, ref: id, type, gen, seq, deleted: 0 }))
    .sort((a, b) => a.ns === b.ns ? (a.ref < b.ref ? -1 : 1) : a.ns < b.ns ? -1 : 1)
  const baseline = await measure(q, expected)
  const coalesced = await measure({ ...q, coalesce: true }, expected)
  await assert.rejects(app.backlinks({ ...q, coalesce: true, maxBytes: coalesced.stats.bytes - 1 }), /range budget/)
  return { baseline, coalesced }
}

try {
  for (let i = 0; i < docs.length; i += 50) assert.equal(await app.ingest(docs.slice(i, i + 50)), 50)
  const [initial] = await app.flush()
  assert.equal(initial.reverse.written, 1)
  const all = await compare(sources)
  assert.equal(all.coalesced.stats.ranges, 1)
  assert.equal(all.coalesced.stats.bytes, initial.reverse.bytes)
  const restricted = await compare(sources.slice(0, 1))
  const verbMiss = await compare(sources, false, 'other')

  const first = docs[0]
  assert.equal(await app.ingest([{ ...first, seq: 51, rels: [{ ...first.rels[0], deleted: 1 }] }]), 1)
  await app.flush({ deferReverse: true })
  const pending = await compare(sources, true)
  assert.equal(pending.coalesced.stats.pendingFiles, 1)
  const delta = await app.flushReverse()
  const indexed = await compare(sources, true)
  assert.equal(indexed.coalesced.stats.ranges, 2)
  assert.equal(indexed.coalesced.stats.bytes, initial.reverse.bytes + delta.bytes)
  console.log(JSON.stringify({
    node: process.version, runtime: 'Local Miniflare, synthetic 100 streams × 50 edges, four namespaces', target,
    accounting: 'Per query. GETs and bytes include source and reverse heads. stats.ranges and stats.bytes cover Parquet only.',
    checks: 'Full rows, independent R2 GET counts, ETags, physical bytes and one-byte-under budget rejection passed.',
    initial: { sync: initial.reverse, all, restricted, verbMiss }, tombstone: { pending, sync: delta, indexed },
  }, null, 2))
} finally {
  await app.close()
}
