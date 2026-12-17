import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fixture, idOf } from './fixture.mjs'
import { readLocal, start } from './local.mjs'
import { rollup } from './mapreduce.mjs'
import { headKey } from './shared.mjs'

const ns = 'example.test/incremental'
const size = 256
const seed = Array.from({ length: size }, (_, i) => fixture(ns, i + 1))
const point = { ns, where: { id: idOf(17) }, columns: ['seq'] }
const inverse = { ns, table: 'rels', where: { id: idOf(1), dir: 'in', ref: idOf(17) }, columns: ['seq'] }

function remove(seq, index) {
  const row = fixture(ns, seq, { index })
  return { ...row, deleted: 1, rels: row.rels.map(edge => ({ ...edge, deleted: 1 })) }
}

async function publish(app, rows) {
  assert.equal(await app.ingest(rows), rows.length)
  await app.flush()
  return app.pin(ns)
}

function checkLayout(base, head, expectedDeltas) {
  for (const kind of ['docs', 'rels']) {
    const part = head[kind][0]
    assert.equal(part.deltas?.length ?? 0, expectedDeltas, kind)
    assert.equal(part.name === base[kind][0].name, expectedDeltas > 0, kind)
  }
}

test('a missing or rolled-back head cannot make a partial set of dirty partitions look complete', async t => {
  const app = await start({ buckets: 4 })
  t.after(() => app.close())
  const base = await publish(app, seed)
  const key = await headKey(ns, 'main')
  await app.files.delete(key)
  const first = await publish(app, [remove(257, 17)])
  assert.equal((await app.read({ ns })).rows.length, size - 1)
  assert.equal((await app.read({ ns, table: 'rels' })).rows.length, 2 * (size - 1))
  // A stale manifest still has the right writer and a valid source prefix.
  await app.files.put(key, JSON.stringify(base))
  await publish(app, [remove(258, 18)])
  for (const query of [point, inverse]) {
    assert.deepEqual((await app.read(query)).rows, [])
    assert.deepEqual((await app.read({ ...query, snapshot: first })).rows, [])
    assert.deepEqual((await app.read({ ...query, snapshot: base })).rows, [{ seq: 18 }])
  }
})

test('status filters, tombstones and mapper totals see only the winning row for each key', async t => {
  const app = await start()
  t.after(() => app.close())
  const base = await publish(app, seed)
  const edit = fixture(ns, 257, { index: 17 })
  edit.data = JSON.stringify({ ...JSON.parse(edit.data), status: 'closed', count: 600 })
  edit.h = createHash('sha256').update(edit.data + edit.content).digest().readBigUInt64BE().toString()
  const head = await publish(app, [edit, remove(258, 18)])
  checkLayout(base, head, 1)
  const newest = await app.read({ ...point, where: { ...point.where, status: 'open' } })
  assert.deepEqual(newest.rows, [])
  assert.equal(newest.stats.files, 1)
  assert.equal((await app.read({ ...point, where: { id: idOf(18) } })).stats.files, 1)
  assert.equal((await app.read({ ...point, where: { id: idOf(19) } })).stats.files, 2)
  const open = seed.filter((_, i) => i !== 17 && i !== 18)
  const ids = await app.read({ ns, where: { status: 'open' }, columns: ['id'] })
  assert.deepEqual(ids.rows.map(row => row.id).sort(), open.map(row => row.id))
  assert.deepEqual((await app.read({ ...point, where: { status: 'closed' } })).rows, [{ seq: 257 }])
  for (const [table, where] of [
    ['docs', { id: idOf(18) }],
    ['rels', { id: idOf(18), dir: 'out' }],
    ['rels', { id: idOf(1), dir: 'in', ref: idOf(18) }],
  ]) {
    const query = { ns, table, where, columns: ['seq', 'deleted'] }
    assert.deepEqual((await app.read(query)).rows, [])
    assert.deepEqual((await app.read({ ...query, includeDeleted: true })).rows, [{ seq: 258, deleted: 1 }])
  }
  const sum = open.reduce((n, row) => n + JSON.parse(row.data).count, 0)
  for (const [status, count, total] of [['open', 254, sum], ['closed', 1, 600], [undefined, 255, sum + 600]]) {
    const result = await rollup([{ ns, branch: 'main', part: head.docs[0] }], [app.map], status)
    assert.deepEqual([result.rows, result.sum], [count, total])
  }
})

test('the third small edit folds two deltas and a quarter-base change rebuilds both tables', async t => {
  const app = await start({ policy: { defaults: { maxDeltas: 2, compactRatio: 0.25 } } })
  t.after(() => app.close())
  const base = await publish(app, seed)
  const first = await publish(app, [fixture(ns, 257, { index: 17 })])
  const second = await publish(app, [remove(258, 18)])
  const folded = await publish(app, [fixture(ns, 259, { index: 17 })])
  checkLayout(base, first, 1)
  checkLayout(base, second, 2)
  checkLayout(base, folded, 1)
  for (const kind of ['docs', 'rels']) {
    assert.notEqual(folded[kind][0].deltas[0].name, first[kind][0].deltas[0].name)
  }
  const many = Array.from({ length: size / 4 }, (_, i) => fixture(ns, 260 + i, { index: i + 64 }))
  const rebuilt = await publish(app, many)
  checkLayout(base, rebuilt, 0)
  for (const [snapshot, seq] of [[base, 18], [first, 257], [second, 257], [folded, 259], [rebuilt, 259]]) {
    for (const query of [point, inverse]) {
      assert.deepEqual((await app.read({ ...query, snapshot })).rows, [{ seq }])
    }
    const { rows } = await app.read({ ns, snapshot, where: { id: idOf(18) } })
    assert.equal(rows.length, snapshot === base || snapshot === first ? 1 : 0)
  }
  const current = await app.read({ ns, columns: ['id', 'seq'] })
  const versions = new Map(current.rows.map(row => [row.id, row.seq]))
  for (const row of many) assert.equal(versions.get(row.id), row.seq)
})

test('an interrupted append survives restart, keeps earlier pins readable and exports every delta', async t => {
  const persist = await mkdtemp(join(tmpdir(), 'incremental-'))
  const dir = join(persist, 'files')
  let app = await start({ persist })
  t.after(async () => { await app.close(); await rm(persist, { recursive: true }) })
  const base = await publish(app, seed)
  const old = await publish(app, [fixture(ns, 257, { index: 17 })])
  await app.ingest([remove(258, 17)])
  await assert.rejects(app.flush({ failBeforeHead: true }), /injected failure/)
  assert.deepEqual(await app.pin(ns), old)
  await app.close()
  app = await start({ persist })
  assert.deepEqual(await app.pin(ns), old)
  await app.flush()
  checkLayout(base, await app.export(dir, ns), 2)
  for (const query of [point, inverse]) {
    assert.deepEqual((await app.read({ ...query, snapshot: old })).rows, [{ seq: 257 }])
    assert.deepEqual((await app.read(query)).rows, [])
    assert.deepEqual((await readLocal(dir, query)).rows, [])
    assert.deepEqual((await readLocal(dir, { ...query, includeDeleted: true })).rows, [{ seq: 258 }])
  }
})

test('a namespace can opt out of deltas for even a single change', async t => {
  const app = await start({ policy: { defaults: { maxDeltas: 2 }, namespaces: { [ns]: { maxDeltas: 0 } } } })
  t.after(() => app.close())
  const base = await publish(app, seed)
  checkLayout(base, await publish(app, [fixture(ns, 257, { index: 17 })]), 0)
  assert.deepEqual((await app.read(point)).rows, [{ seq: 257 }])
})
