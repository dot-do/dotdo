import assert from 'node:assert/strict'
import { mkdtemp, rm, truncate } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fixture, idOf } from './fixture.mjs'
import { readLocal, start } from './local.mjs'
import { Catalog } from './catalog.mjs'
import { combine, rollup } from './mapreduce.mjs'
import { ranges } from './reader.mjs'
import { headKey } from './shared.mjs'

const ns = 'test.example/acme'
async function sandbox(t, options) {
  const app = await start(options)
  t.after(() => app.close())
  return app
}

test('a failed publication leaves both tables at the old head and retries after restart', async t => {
  const persist = await mkdtemp(join(tmpdir(), 'projection-'))
  let app = await start({ persist })
  t.after(async () => { await app.close(); await rm(persist, { recursive: true }) })
  const first = fixture(ns, 1, { index: 17 })
  await app.ingest([first])
  await app.flush()
  const before = await app.pin(ns)
  const update = fixture(ns, 2, { index: 17 })
  await app.ingest([update])
  await assert.rejects(app.flush({ failBeforeHead: true }), /injected failure/)
  assert.deepEqual(await app.pin(ns), before)
  await app.close()
  app = await start({ persist })
  assert.deepEqual(await app.pin(ns), before)
  assert.equal(await app.ingest([update]), 0)
  await app.flush()
  assert.deepEqual((await app.read({ ns })).rows.map(r => r.h), [update.h])
  assert.deepEqual((await app.read({ ns, table: 'rels' })).rows.map(r => r.seq), [2, 2])
  assert.deepEqual(await app.flush(), [])
})

test('a different edge at the same log position rolls back the whole batch', async t => {
  const app = await sandbox(t)
  const a = fixture(ns, 1), b = fixture(ns, 2)
  assert.equal(await app.ingest([a, a]), 1)
  await assert.rejects(app.ingest([b, { ...a, rels: [] }]), /conflicting replay/)
  assert.equal(await app.ingest([b]), 1)
  for (const conflict of [{ obj: 'new-owner' }, { type: 'Other' }]) {
    await assert.rejects(app.ingest([{ ...a, seq: 3, ...conflict }]), /ambiguous id|owner change/)
  }
  await app.flush()
  assert.equal((await app.pin(ns)).streams[0].high, 2)
})

test('a gap blocks publication, then a late edge updates both directions without reverting the doc', async t => {
  const app = await sandbox(t, { buckets: 4 })
  const first = fixture(ns, 1, { index: 17, withEdge: false })
  await app.ingest([first])
  await app.flush()
  const last = fixture(ns, 3, { index: 17, withEdge: false })
  const late = fixture(ns, 2, { index: 17 })
  await app.ingest([last])
  assert.deepEqual((await app.flush())[0].gaps, [{ obj: first.obj, gen: 1, high: 3, received: 2 }])
  assert.equal((await app.read({ ns })).rows[0].seq, 1)
  await app.ingest([late])
  await app.flush()
  assert.equal((await app.read({ ns })).rows[0].seq, 3)
  for (const [dir, id, ref] of [['out', first.id, idOf(1)], ['in', idOf(1), first.id]]) {
    const query = { ns, table: 'rels', where: { id, dir, verb: 'near' }, columns: ['ref', 'seq'] }
    assert.deepEqual((await app.read(query)).rows, [{ ref, seq: 2 }])
  }
})

test('a newer generation masks later-arriving old puts only in its namespace and branch', async t => {
  const app = await sandbox(t, { shards: 2 })
  const a = fixture(ns, 1)
  const gone = { ...a, gen: 2, deleted: 1, rels: [{ ...a.rels[0], deleted: 1 }] }
  const peer = fixture('test.example/beta', 1), draft = fixture(ns, 1, { branch: 'draft' })
  await app.ingest([a, peer, gone, draft, fixture(ns, 2, { index: 0 })])
  await app.flush()
  for (const table of ['docs', 'rels']) {
    assert.deepEqual((await app.read({ ns, table })).rows, [])
    const expected = table === 'docs' ? 1 : 2
    const raw = await app.read({ ns, table, includeDeleted: true })
    assert.equal(raw.rows.length, expected)
    assert.ok(raw.rows.every(r => r.gen === 2 && r.deleted === 1))
    for (const { ns, branch } of [peer, draft]) {
      const { rows } = await app.read({ ns, branch, table })
      assert.equal(rows.length, expected)
      assert.ok(rows.every(r => r.ns === ns && r.branch === branch && !r.deleted))
    }
  }
})

test('pinned range reads reject stale metadata and truncated ranges on the Node R2 proxy', async t => {
  const { files } = await sandbox(t)
  const read = ranges(files)
  const name = 'range-test'
  const { etag, size } = await files.put(name, new Uint8Array([0, 1, 2, 3]))
  const part = { name, etag, size }
  assert.deepEqual(new Uint8Array(await read(part, 1, 2)), new Uint8Array([1, 2]))
  await assert.rejects(read({ ...part, size: size + 1 }, 1, 2), /invalid segment/)
  await assert.rejects(read(part, 1, size), /invalid segment/)
  await files.put(name, new Uint8Array([4, 5, 6, 7]))
  await assert.rejects(read(part, 1, 2), /invalid segment/)
})

test('real Parquet prunes groups, honors projections and budgets, and matches exported files', async t => {
  const app = await sandbox(t)
  const dir = await mkdtemp(join(tmpdir(), 'published-'))
  t.after(() => rm(dir, { recursive: true }))
  const inputs = Array.from({ length: 1024 }, (_, i) => fixture(ns, i + 1, { withEdge: false }))
  for (let i = 0; i < inputs.length; i += 256) await app.ingest(inputs.slice(i, i + 256))
  await app.flush()
  const part = (await app.export(dir, ns)).docs[0]
  const point = { ns, where: { id: idOf(672) }, columns: ['data', 'h'] }
  const open = { ns, where: { status: 'open' }, columns: ['id', 'count'] }
  for (const query of [point, open]) {
    const { rows, stats } = await app.read(query)
    assert.equal(stats.groups, 4)
    assert.equal(stats.selected, 1)
    assert.ok(stats.bytes > stats.footerBytes && stats.bytes < part.size)
    assert.deepEqual(rows, (await readLocal(dir, query)).rows)
    await assert.rejects(app.read({ ...query, maxBytes: stats.bytes - 1 }), /range budget/)
    if (query === point) assert.deepEqual(rows, [{ data: inputs[672].data, h: inputs[672].h }])
    else assert.deepEqual(rows, Array.from({ length: 256 }, (_, i) => ({ id: idOf(i), count: i % 97 })))
  }
  assert.deepEqual((await app.read({ ns, where: { id: 'absent' } })).rows, [])
  await truncate(join(dir, part.name), part.size - 1)
  await assert.rejects(readLocal(dir, point), /short range|corrupt/)
  await app.files.put(part.name, new Uint8Array(part.size))
  await assert.rejects(app.read(point), /missing, changed or invalid segment/)
  await app.files.delete(part.name)
  await assert.rejects(app.read(point), /missing, changed or invalid segment/)
})

test('an exported pin reads its own documents and backlinks even after the head moves or disappears', async t => {
  const app = await sandbox(t, { policy: { defaults: { reverseEdges: 'global' } } })
  const dir = await mkdtemp(join(tmpdir(), 'pinned-'))
  t.after(() => rm(dir, { recursive: true }))
  const first = fixture(ns, 1)
  await app.ingest([first])
  await app.flush()
  const snapshot = await app.export(dir, ns)
  await app.ingest([{ ...first, seq: 2, deleted: 1, rels: [{ ...first.rels[0], deleted: 1 }] }])
  await app.flush()
  await app.export(dir, ns)

  const queries = [
    { ns, columns: ['seq'] },
    { ns, table: 'rels', where: { dir: 'in' }, columns: ['seq'] },
  ]
  for (const query of queries) {
    const latest = await readLocal(dir, query)
    assert.deepEqual(latest.rows, [])
    assert.deepEqual((await readLocal(dir, { ...query, snapshot })).rows, [{ seq: 1 }])
    assert.ok(latest.stats.headBytes > 0)
  }
  await rm(join(dir, await headKey(ns, 'main')))
  for (const query of queries) {
    const pinned = { ...query, snapshot }
    const local = await readLocal(dir, pinned)
    assert.deepEqual(local.rows, (await app.read(pinned)).rows)
    assert.equal(local.stats.headBytes, 0)
    await assert.rejects(readLocal(dir, { ...pinned, branch: 'draft' }), /wrong namespace or branch/)
  }
  await rm(join(dir, snapshot.docs[0].name))
  await assert.rejects(readLocal(dir, { ns, snapshot }), /ENOENT|Unable to open file/)
})

test('an export rejects a stale segment pin without replacing the last complete local head', async t => {
  const app = await sandbox(t)
  const dir = await mkdtemp(join(tmpdir(), 'export-'))
  t.after(() => rm(dir, { recursive: true }))
  await app.ingest([fixture(ns, 1)])
  await app.flush()
  await app.export(dir, ns)
  await app.ingest([fixture(ns, 2)])
  await app.flush()
  const key = await headKey(ns, 'main')
  const head = await app.pin(ns)
  await app.files.put(key, JSON.stringify({ ...head, branch: 'draft' }))
  await assert.rejects(app.export(dir, ns), /wrong source head/)
  head.docs[0].etag = 'stale'
  await app.files.put(key, JSON.stringify(head))
  await assert.rejects(app.export(dir, ns), /invalid segment/)
  assert.deepEqual((await readLocal(dir, { ns, columns: ['seq'] })).rows, [{ seq: 1 }])
})

test('source validation, stale pins, edge overlay and compaction preserve the same answers', async t => {
  const peers = []
  const app = await sandbox(t, { peers })
  peers.push(app)
  const catalog = new Catalog(peers, ns)
  const src = 'customer'
  const input = seq => ({
    ...fixture(ns, seq, { index: 0 }), obj: src, id: src + ':one',
    rels: [{ verb: 'tag', ref: 'blue', deleted: (seq + 1) % 2 }],
  })
  await assert.rejects(app.produce([{ ...input(1), obj: 'a:b', id: 'a:b:c' }]), /invalid source/)
  await assert.rejects(app.produce([{ ...input(1), data: '[]' }]), /expected a JSON document/)
  const snapshots = []
  const refs = async pin => (await catalog.query(pin, 'rels',
    { id: 'blue', dir: 'in', verb: 'tag' }, ['ref'])).rows.map(r => r.ref)
  for (let seq = 1; seq <= 6; seq++) {
    if (seq === 2) await assert.rejects(app.produce([{ ...input(seq), type: 'Other' }]), /ambiguous source/)
    assert.equal((await app.produce([input(seq)])).accepted, 1)
    assert.equal((await app.produce([input(seq)])).accepted, 0)
    await app.flush()
    await assert.rejects(catalog.publish([[src, seq + 1]], 'delta'), /incomplete source/)
    await catalog.publish([[src, seq]], 'delta')
    snapshots.push(await catalog.pin())
  }
  assert.deepEqual(snapshots.map(pin => pin.reverse.length), [1, 2, 3, 4, 5, 1])
  for (const [i, pin] of snapshots.entries()) assert.deepEqual(await refs(pin), i % 2 ? [] : ['customer:one'])
  const edge = { id: 'blue', dir: 'in', verb: 'tag', ref: 'customer:one' }
  for (const i of [3, 4]) {
    const { rows, stats } = await catalog.query(snapshots[i], 'rels', edge, ['seq'])
    assert.deepEqual(rows, i === 3 ? [] : [{ seq: 5 }])
    assert.equal(stats.files, 1, 'an exact hit or tombstone needs only the newest run')
  }
  await assert.rejects(app.seal('no-input', { ns, branch: 'main', senders: [0] }), /incomplete shuffle/)
})

test('the reducer rejects incomplete, duplicate and nonnumeric partials', async t => {
  const app = await sandbox(t)
  await app.ingest([fixture(ns, 1)])
  await app.flush()
  const part = (await app.pin(ns)).docs[0]
  const job = { ns, branch: 'main', part }
  const result = await app.map(job)
  assert.throws(() => combine([job], []), /missing map/)
  assert.throws(() => combine([job], [result, result]), /duplicate map/)
  assert.throws(() => combine([job], [{ ...result, sum: null }]), /unsafe integer/)
  const inflated = task => {
    task.part.rows++
    return { ...result, rows: task.part.rows }
  }
  await assert.rejects(rollup([job], [inflated]), /invalid map row count/)
  assert.equal(part.rows, 1)
  await app.ingest([{ ...fixture(ns, 2), data: '{"count":"no"}' }])
  await app.flush()
  assert.equal((await rollup([job], [app.map])).rows, 1)
  const newer = { ...job, part: (await app.pin(ns)).docs[0] }
  await assert.rejects(rollup([newer], [app.map]), /unsafe integer/)
})

test('an idle writer is valid and a large log interval triggers a full index build', async t => {
  const peers = []
  peers.push(await sandbox(t, { peers }), await sandbox(t, { peers }))
  const { bucket } = await import('./shared.mjs')
  const src = 'customer'
  const app = peers[bucket(src, 2)]
  const catalog = new Catalog(peers, ns)
  const rows = Array.from({ length: 502 }, (_, i) => ({
    ...fixture(ns, i + 1), obj: src, id: src + ':' + i,
  }))
  await app.produce(rows.slice(0, 1))
  await app.flush()
  await catalog.publish([[src, 1]], 'full')
  await app.produce(rows.slice(1, 301))
  await app.produce(rows.slice(301))
  await app.flush()
  await catalog.publish([[src, 502]], 'delta')
  const pin = await catalog.pin()
  assert.equal(pin.reverse.length, 1)
  assert.equal((await catalog.query(pin, 'rels', { id: idOf(0), dir: 'in' }, ['ref'])).rows.length, 16)
})

test('a lagging projector cannot replace a newer published head', async t => {
  const app = await sandbox(t)
  await app.ingest([fixture(ns, 1)])
  await app.flush()
  const head = await app.pin(ns)
  head.streams[0].high = head.streams[0].received = 3
  await app.files.put(await headKey(ns, 'main'), JSON.stringify(head))
  await app.ingest([fixture(ns, 2)])
  await assert.rejects(app.flush(), /behind published head/)
  assert.deepEqual(await app.pin(ns), head)
  await app.ingest([fixture(ns, 3)])
  await app.flush()
  assert.equal((await app.pin(ns)).docs[0].rows, 3)
})
