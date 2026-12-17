import assert from 'node:assert/strict'
import { fixture } from './fixture.mjs'
import { start } from './local.mjs'

const ns = 'example.test/amplification'
const target = 'https://schema.org.ai/Dataset'
const initial = Array.from({ length: 8192 }, (_, i) => fixture(ns, i + 1, { withEdge: i < 8182 }))
const edits = Array.from({ length: 12 }, (_, i) =>
  fixture(ns, initial.length + i + 1, { index: 101 + 601 * i, withEdge: false }))

// Keep the document bytes unchanged while one edge moves away and back again.
const subject = initial[17]
const refs = [subject.rels[0].ref, target, 'https://schema.org.ai/Place', 'https://schema.org.ai/Thing', target]
const churn = refs.slice(1).map((ref, i) => {
  const seq = initial.length + edits.length + i + 1
  return { ...subject, seq, ts: subject.ts + (seq - subject.seq) / 1000, rels: [
    { verb: 'near', ref: refs[i], deleted: 1 }, { verb: 'near', ref, deleted: 0 },
  ] }
})

function totals(rounds) {
  const result = {}
  for (const round of rounds) {
    for (const [key, value] of Object.entries(round)) result[key] = (result[key] ?? 0) + value
  }
  result.durationMs = +result.durationMs.toFixed(2)
  return result
}

async function measure(maxDeltas, reverseEdges, reverseMinRows = 1) {
  const policy = {
    defaults: { maxDeltas, compactRatio: 0.25, reverseEdges, reverseMinRows },
    reverse: { buckets: 2, maxDeltas: 4, compactRatio: 0.25 },
  }
  const app = await start({ buckets: 1, policy })
  const reads = []
  async function publish(rows) {
    const begin = performance.now()
    for (let i = 0; i < rows.length; i += 100) {
      const batch = rows.slice(i, i + 100)
      assert.equal(await app.ingest(batch), batch.length)
    }
    const [source] = await app.flush()
    const durationMs = performance.now() - begin
    const { reverse } = source
    assert.ok(source.headBytes > 0 && source.written > 0)
    if (reverseEdges !== 'global') assert.equal(reverse?.written ?? 0, 0)
    const head = await app.pin(ns)
    const { seq: high, obj, gen } = rows.at(-1)
    assert.deepEqual(head.streams, [{ obj, gen, high, received: high }])
    const reverseParquetPuts = reverse?.written ?? 0
    const reverseHeadBytes = reverse?.headBytes ?? 0
    const headPuts = 1 + Number(reverseHeadBytes > 0)
    return {
      mutations: rows.length, durationMs, sourceParquetBytes: source.bytes, reverseParquetBytes: reverse?.bytes ?? 0,
      sourceParquetPuts: source.written, reverseParquetPuts, sourceHeadBytes: source.headBytes, reverseHeadBytes,
      headBytes: source.headBytes + reverseHeadBytes, headPuts, puts: source.written + reverseParquetPuts + headPuts,
    }
  }
  async function verify(seq, table, where, columns, expected) {
    const { rows, stats } = await app.read({ ns, table, where, columns })
    assert.deepEqual(rows, expected)
    reads.push({ seq, table, where, rows: rows.length, stats })
  }
  try {
    const bulk = await publish(initial)
    if (reverseEdges === 'global') assert.ok(bulk.reverseParquetBytes > 0)
    const documents = [], relationships = []
    const before = await app.pin(ns)
    for (const edit of edits) documents.push(await publish([edit]))
    assert.deepEqual((await app.pin(ns)).rels, before.rels)
    for (const { seq, id, h } of [edits[0], edits.at(-1)]) {
      await verify(edits.at(-1).seq, 'docs', { id }, ['seq', 'h'], [{ seq, h }])
    }
    for (const update of churn) {
      relationships.push(await publish([update]))
      const ref = update.rels[1].ref
      await verify(update.seq, 'rels', { dir: 'out', id: subject.id, verb: 'near' }, ['ref'], [{ ref }])
      await verify(update.seq, 'rels', { dir: 'in', id: target, verb: 'near' }, ['ref'],
        ref === target ? [{ ref: subject.id }] : [])
    }
    if (reverseMinRows === 8) {
      assert.deepEqual(relationships.map(r => r.headPuts), [1, 1, 1, 2])
      assert.equal(reads.at(-1).stats.pendingFiles, 0)
    }
    return {
      policy, initial: totals([bulk]), documentEdits: totals(documents), edgeEdits: totals(relationships),
      updates: totals([...documents, ...relationships]), total: totals([bulk, ...documents, ...relationships]), reads,
    }
  } finally {
    await app.close()
  }
}

const layouts = []
for (const [limit, mode, min] of [[0, 'local'], [4, 'local'], [4, 'global'], [4, false], [4, 'global', 8]]) {
  layouts.push(await measure(limit, mode, min))
}
console.log(JSON.stringify({
  node: process.version, sourceBuckets: 1, initialEdges: initial.length - 10, batch: 100,
  durationScope: 'Local Miniflare ingestion through flush, excluding verification reads and startup', layouts,
}, null, 2))
