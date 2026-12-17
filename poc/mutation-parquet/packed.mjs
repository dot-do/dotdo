import assert from 'node:assert/strict'
import { fixture } from './fixture.mjs'
import { start } from './local.mjs'

const ns = 'packed.example'
const target = 'schema.org.ai/Dataset'
const query = { sources: [ns], target, verb: 'type' }
const policy = { defaults: { reverseEdges: 'global' } }

async function trial(packed, owners, batch) {
  const count = 5000
  const perOwner = count / owners
  assert.equal(perOwner % batch, 0)
  const changes = Array.from({ length: owners }, (_, i) => {
    const obj = 'owner' + i
    return Array.from({ length: perOwner }, (_, j) => ({
      ...fixture(ns + '/' + obj, j + 1), ns, obj, id: obj + ':' + j, rels: [{ verb: 'type', ref: target, deleted: 0 }],
    }))
  })
  const app = await start({ policy, packed })
  try {
    const begin = performance.now()
    let next = 0, sqlWrites = 0
    await Promise.all(Array.from({ length: Math.min(8, owners) }, async () => {
      while (next < owners) {
        const rows = changes[next++]
        for (let k = 0; k < perOwner; k += batch) {
          const result = await app.produce(rows.slice(k, k + batch))
          assert.equal(result.accepted, batch)
          if (packed) sqlWrites += result.sqlWrites
        }
      }
    }))
    const sent = performance.now()
    const [report] = await app.flush({ deferReverse: true })
    const published = performance.now()
    const reverse = await app.flushReverse()
    const end = performance.now()
    const head = await app.pin(ns)
    assert.equal(head.streams.length, owners)
    assert.ok(head.streams.every(s => s.high === perOwner && s.received === s.high))
    const { rows } = await app.backlinks(query)
    assert.deepEqual(rows.map(r => r.ref).sort(), changes.flat().map(r => r.id).sort())
    const docs = await app.read({ ns, columns: ['id', 'seq', 'data', 'h'] })
    assert.deepEqual(docs.rows.sort((a, b) => a.id.localeCompare(b.id)), changes.flat()
      .map(({ id, seq, data, h }) => ({ id, seq, data, h })).sort((a, b) => a.id.localeCompare(b.id)))
    assert.equal((await app.produce(changes[0].slice(0, batch))).accepted, 0)
    const edit = changes[0].slice(0, batch).map(r => ({ ...r, seq: r.seq + perOwner,
      rels: [{ ...r.rels[0], deleted: 1 }] }))
    const update = await app.produce(edit)
    const [flush] = await app.flush()
    assert.equal((await app.backlinks(query)).rows.length, count - batch)
    return {
      packed, owners, batch, count, intakeMs: Math.round(sent - begin), sourcePublishMs: Math.round(published - sent),
      syncMs: Math.round(end - published), sourcePerSec: Math.round(count * 1000 / (published - begin)),
      throughReversePerSec: Math.round(count * 1000 / (end - begin)),
      sourceBytes: report.bytes, reverseBytes: reverse.bytes, writerSqliteBytesAfterEdit: (await app.sizes())[0],
      ...(packed && { bulkProjectorSqlWrites: sqlWrites + report.sqlWrites, edit: {
        mutations: batch, projectorIntakeWrites: update.sqlWrites, projectorPublishWrites: flush.sqlWrites,
      } }),
    }
  } finally { await app.close() }
}

const trials = []
for (const [owners, batch] of [[100, 50], [10, 100], [10, 500]]) {
  for (const packed of [false, true]) trials.push(await trial(packed, owners, batch))
}
console.log(JSON.stringify({ node: process.version, trials,
  timing: 'One local run each. Source through R2 head, then independent reverse scan. Verification and edit outside timer.',
  meter: 'Packed projector cursor writes only. Excludes source SQL, future log retirement and any reads.' }, null, 2))
