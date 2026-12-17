import assert from 'node:assert/strict'
import { fixture, idOf } from './fixture.mjs'
import { start } from './local.mjs'

const ns = 'example.test/growing'
const ms = n => +n.toFixed(2)

async function measure(buckets, steps) {
  const app = await start({ buckets })
  const results = []
  let seq = 0, previous = 0
  try {
    for (const total of steps) {
      const inserts = Array.from({ length: total - previous }, (_, i) =>
        fixture(ns, ++seq, { index: previous + i }))
      const start = performance.now()
      for (let i = 0; i < inserts.length; i += 100) {
        const batch = inserts.slice(i, i + 100)
        assert.equal(await app.ingest(batch), batch.length)
      }
      const ingested = performance.now()
      const [bulk] = await app.flush()
      const done = performance.now()
      const before = await app.pin(ns)
      const count = parts => Object.values(parts).reduce((n, part) => n + part.rows, 0)
      assert.equal(count(before.docs), total)
      assert.equal(count(before.rels), 2 * total)

      // A document edit with no edge changes should touch only its docs partition.
      const row = fixture(ns, ++seq, { index: 17, withEdge: false })
      const editStart = performance.now()
      await app.ingest([row])
      const [edit] = await app.flush()
      const editMs = ms(performance.now() - editStart)
      assert.equal(edit.written, 1)
      const after = await app.pin(ns)
      assert.deepEqual(before.rels, after.rels)
      const point = await app.read({ ns, where: { id: idOf(17) }, columns: ['data'] })
      assert.deepEqual(point.rows, [{ data: row.data }])
      const edge = await app.read({ ns, table: 'rels', where: { id: idOf(17), dir: 'out' }, columns: ['ref'] })
      assert.deepEqual(edge.rows, [{ ref: idOf(1) }])
      results.push({ total, inserted: inserts.length, intakeMs: ms(ingested - start), flushMs: ms(done - ingested),
        insertedPerSec: Math.round(1000 * inserts.length / (done - start)), written: bulk.written,
        parquetBytes: bulk.bytes, sqliteBytes: (await app.sizes())[0], editMs, editBytes: edit.bytes,
        pointBytes: point.stats.headBytes + point.stats.bytes })
      previous = total
    }
    if (buckets === 1) {
      const pin = await app.pin(ns)
      await app.ingest([fixture(ns, ++seq, { index: previous })])
      await assert.rejects(app.flush(), /segment too large/)
      assert.deepEqual(await app.pin(ns), pin)
    }
    return { buckets, results }
  } finally {
    await app.close()
  }
}

console.log(JSON.stringify({ node: process.version, batch: 100,
  one: await measure(1, [2048, 4096, 8192]),
  eight: await measure(8, [2048, 4096, 8192, 16384, 32768]),
}, null, 2))
