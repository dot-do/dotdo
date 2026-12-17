import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { start, readLocal } from './local.mjs'
import { fixture, idOf } from './fixture.mjs'
import { Catalog } from './catalog.mjs'
import { bucket, headKey } from './shared.mjs'

const schema = 'schema.org.ai/Dataset', repo = 'github.com/vercel/next.js'
const a = 'examples.test/a', b = 'examples.test/b'
const declaration = (ref = schema, deleted = 0) => ({ verb: 'type', ref, deleted })
const record = (ns, seq, rels, index = seq - 1, branch = 'main') =>
  ({ ...fixture(ns, seq, { index, branch }), rels })
const globalPolicy = { defaults: { reverseEdges: 'global' }, reverse: { buckets: 1, maxDeltas: 2 } }
const reverse = (ns, id = schema) => ({ ns, table: 'rels', where: { id, dir: 'in', verb: 'type' }, columns: ['ref'] })

for (const packed of [false, true]) {
  test(`${packed ? 'packed' : 'general'} backlinks skip unrelated deltas without hiding tombstones`, async t => {
    const app = await start({ packed, policy: globalPolicy })
    t.after(() => app.close())
    const write = packed ? app.produce : app.ingest
    const edge = (seq, id, ref, deleted) => ({
      ...record(a, seq, [declaration(ref, deleted)], id), obj: 'owner', id: 'owner:' + id,
    })
    const ref = 'https://SCHEMA.org.ai/Dataset'
    await write(Array.from({ length: 32 }, (_, i) => edge(i + 1, i, i ? repo : ref, 0)))
    await app.flush()
    const q = { sources: [a], target: schema, verb: 'type', coalesce: true }
    await write([edge(33, 1, repo, 1)])
    await app.flush({ deferReverse: true })
    const pinned = await app.pinBacklinks(q.sources)
    await write([edge(34, 0, ref, 1)])
    await app.flush({ deferReverse: true })
    const before = await pinned.lookup(q)
    assert.deepEqual(before.rows.map(r => r.ref), ['owner:0'])
    assert.equal(before.stats.pendingFiles, 0)
    const now = await app.backlinks(q)
    assert.deepEqual(now.rows, [])
    assert.equal(now.stats.pendingFiles, 1)
    assert.equal(now.stats.ranges, 2)
    assert.equal((await app.backlinks({ ...q, match: 'domain' })).stats.pendingFiles, 2)
    assert.equal((await app.backlinks({ ...q, verb: undefined })).stats.pendingFiles, 2)
    await assert.rejects(app.backlinks({ ...q, maxBytes: now.stats.bytes - 1 }), /range budget/)
    await app.flushReverse()
    assert.equal((await app.backlinks({ ...q, target: repo })).rows.length, 30)
    assert.deepEqual((await pinned.lookup(q)).rows, before.rows)
  })
}

test('one shared file pools namespaces and branches, with explicit source scope and segment-safe URL matching', async t => {
  const app = await start({ policy: globalPolicy, shards: 4 })
  t.after(() => app.close())
  await app.ingest([
    record(a, 1, [declaration(), { verb: 'uses', ref: repo, deleted: 0 }]),
    record(a, 2, [{ verb: 'mentions', ref: schema, deleted: 0 }, declaration('https://' + repo + '-old')]),
    record(b, 1, [declaration('https://SCHEMA.ORG.AI/Dataset'), declaration('https://' + repo + '/issues/21')]),
    record(b, 2, [declaration('https://github.com/other/project')]),
    record(b, 1, [declaration()], 0, 'draft'),
  ])
  const reports = await app.flush()
  assert.equal(reports[0].reverse.written, 1)
  assert.equal(reports[0].reverse.scopes, 3)
  const query = { sources: [a, b], target: schema, verb: 'type' }
  const { rows, stats } = await app.backlinks(query)
  assert.equal(stats.indexedScopes, 2)
  assert.equal(stats.files, 1)
  assert.deepEqual(rows.map(r => [r.ns, r.branch, r.ref]).sort(), [[a, 'main', idOf(0)], [b, 'main', idOf(0)]])
  assert.equal((await app.backlinks({ ...query, sources: [a] })).rows.length, 1)
  assert.equal((await app.backlinks({ ...query, sources: [{ ns: b, branch: 'draft' }] })).rows[0].branch, 'draft')
  assert.equal((await app.backlinks({ sources: [a, b], target: schema })).rows.length, 3)
  for (const [match, count] of [['exact', 1], ['base', 2], ['domain', 4]]) {
    assert.equal((await app.backlinks({ sources: [a, b], target: repo, match })).rows.length, count)
  }
  await assert.rejects(app.backlinks({ target: schema }), /source scopes/)
  await assert.rejects(app.backlinks({ ...query, maxBytes: 1 }), /budget/)
})

test('deferred writes, failed index publish, independent compaction and old pins remain exact', async t => {
  const app = await start({ policy: globalPolicy })
  t.after(() => app.close())
  const seed = Array.from({ length: 256 }, (_, i) => record(a, i + 1, [declaration(i ? 'topic-' + i : schema)]))
  await app.ingest(seed)
  await app.flush()
  const base = await app.pin(a)
  const pinned = await app.pinBacklinks([a])
  assert.equal(pinned.stats.sourceHeads, 1)
  const query = { sources: [a], target: schema, verb: 'type' }
  const refs = async () => (await app.backlinks(query)).rows.map(r => r.ref)
  for (let i = 0; i < 7; i++) {
    await app.ingest([record(a, 257 + i, [declaration(schema, (i + 1) % 2)], 0)])
    if (!i) await assert.rejects(app.flush({ failBeforeReverse: true }), /injected reverse/)
    else await app.flush({ deferReverse: i === 1 || i === 4 })
    const expected = i % 2 ? [idOf(0)] : []
    assert.deepEqual(await refs(), expected)
    assert.deepEqual((await app.read(reverse(a))).rows.map(r => r.ref), expected)
    if (!i) {
      assert.equal((await app.backlinks(query)).stats.pendingFiles, 1)
      assert.equal((await app.flushReverse()).scopes, 1)
      assert.equal((await app.backlinks(query)).stats.pendingFiles, 0)
      assert.deepEqual(await refs(), [])
    }
    assert.deepEqual((await app.read({ ...reverse(a), snapshot: base })).rows, [{ ref: idOf(0) }])
  }
  await app.compactReverse()
  const old = await pinned.lookup({ ...query, sources: [b] })
  assert.deepEqual(old.rows.map(r => [r.ns, r.ref]), [[a, idOf(0)]])
  assert.equal(old.stats.sourceHeads, 0)
  assert.equal((await app.backlinks(query)).stats.pendingFiles, 0)
  assert.deepEqual(await refs(), [])
  const duplicate = { ...query, sources: [a, { ns: a, branch: 'main' }] }
  await assert.rejects(app.backlinks(duplicate), /duplicate source scope/)
  await assert.rejects(app.backlinks(duplicate, [await app.pin(a), base]), /duplicate source scope/)
  assert.equal((await app.read({ ...reverse(a), includeDeleted: true })).rows.length, 1)
  const root = await (await app.files.get('reverse/current.json')).json()
  await app.files.delete(root.parts[0].name)
  await assert.rejects(app.backlinks(query), /missing, changed/)
})

test('per-namespace thresholds, scan only and local overrides avoid redundant writes and survive export', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'reverse-'))
  const low = 'examples.test/low'
  const policy = { ...globalPolicy, namespaces: {
    [a]: { reverseEdges: false }, [b]: { reverseEdges: 'local' }, [low]: { reverseMinRows: 2 },
  } }
  const app = await start({ policy })
  t.after(async () => { await app.close(); await rm(dir, { recursive: true }) })
  await app.ingest([a, b, low].map(ns => record(ns, 1, [declaration()])))
  const reports = await app.flush()
  assert.equal(reports.find(r => r.ns === low).reverse.written, 0)
  assert.equal(await app.files.get('reverse/current.json'), null)
  for (const ns of [a, b, low]) {
    const head = await app.export(dir, ns)
    assert.equal(head.rels[0].rows, ns === b ? 2 : 1)
    assert.deepEqual((await readLocal(dir, reverse(ns))).rows, [{ ref: idOf(0) }])
    assert.deepEqual((await app.read(reverse(ns))).rows, [{ ref: idOf(0) }])
  }
  const q = { sources: [a, b, low], target: schema }
  assert.equal((await app.backlinks(q)).rows.length, 3)
  await app.ingest([record(low, 2, [declaration()])])
  assert.equal((await app.flush())[0].reverse.written, 1)
  assert.equal((await app.backlinks(q)).rows.length, 4)
  const catalog = new Catalog([app], a)
  await catalog.publish([[a + '#main', 1]], 'full')
  const pin = await catalog.pin()
  assert.equal(pin.reverse, undefined)
  assert.deepEqual((await catalog.query(pin, 'rels', reverse(a).where, ['ref'])).rows, [{ ref: idOf(0) }])
})

test('changing reverse mode on restart rebuilds from authoritative outgoing rows without another write', async t => {
  const persist = await mkdtemp(join(tmpdir(), 'reverse-policy-'))
  t.after(() => rm(persist, { recursive: true }))
  for (const [i, mode] of ['local', 'global', false, 'local'].entries()) {
    const app = await start({ persist, policy: { defaults: { reverseEdges: mode } } })
    try {
      if (!i) await app.ingest([record(a, 1, [declaration()])])
      await app.flush()
      const pin = await app.pin(a)
      assert.equal(pin.reverseEdges, mode)
      assert.equal(pin.rels[0].rows, mode === 'local' ? 2 : 1)
      assert.deepEqual((await app.read(reverse(a))).rows, [{ ref: idOf(0) }])
      if (mode === false) {
        await app.compactReverse()
        const root = await (await app.files.get('reverse/current.json')).json()
        assert.deepEqual(root.coverage, {})
        assert.deepEqual(root.parts, {})
        assert.deepEqual((await app.read(reverse(a))).rows, [{ ref: idOf(0) }])
      }
    } finally {
      await app.close()
    }
  }
})

test('a hot namespace queries every participating writer at the catalog cut', async t => {
  const peers = []
  t.after(() => Promise.all(peers.map(peer => peer.close())))
  for (let i = 0; i < 2; i++) peers.push(await start({ policy: globalPolicy }))
  const catalog = new Catalog(peers, a)
  for (const obj of ['s0', 's1']) {
    const peer = peers[bucket(obj, 2)]
    await peer.ingest([{ ...record(a, 1, [declaration()]), obj, id: obj + ':1' }])
    await peer.flush()
  }
  await catalog.publish([['s0', 1], ['s1', 1]])
  const pin = await catalog.pin()
  const peer = peers[bucket('s1', 2)]
  await peer.ingest([{ ...record(a, 2, [declaration(schema, 1)]), obj: 's1', id: 's1:1' }])
  await peer.flush({ deferReverse: true })
  await catalog.publish([['s0', 1], ['s1', 2]])
  const query = { target: schema, verb: 'type' }
  const current = await catalog.backlinks(await catalog.pin(), query)
  assert.equal(current.stats.writers, 2)
  assert.deepEqual(current.rows.map(r => r.ref), ['s0:1'])
  await peer.compactReverse()
  assert.deepEqual((await catalog.backlinks(pin, query)).rows.map(r => r.ref).sort(), ['s0:1', 's1:1'])
})

test('catalog reads share a single budget across writers', async () => {
  const stats = { bytes: 4 << 20, ranges: 128, footerBytes: 10 }
  const peer = { read: () => ({ rows: [], stats }) }
  const catalog = new Catalog([peer, peer], a)
  const query = () => catalog.query({ ns: a, branch: 'main', parts: [{}, {}] }, 'docs', {}, ['id'])
  assert.equal((await query()).stats.footerBytes, 20)
  stats.ranges++
  await assert.rejects(query(), /combined read budget/)
  stats.ranges--
  stats.bytes++
  await assert.rejects(query(), /combined read budget/)
})

test('invalid policies fail before opening a local runtime', async () => {
  for (const defaults of [{ reverseEdges: 'typo' }, { maxDeltas: -1 }, { compactRatio: 0 }, { reverseMinRows: 0 }]) {
    await assert.rejects(start({ policy: { defaults } }), /invalid/)
  }
  await assert.rejects(start({ policy: { default: {} } }), /unknown policy/)
})

test('a restored source head cannot inherit backlinks from a later publication', async t => {
  const app = await start({ policy: globalPolicy })
  t.after(() => app.close())
  await app.ingest([record(a, 1, [declaration()]), record(b, 1, [declaration()])])
  await app.flush()
  const saved = await app.pin(a)
  await app.ingest([record(a, 2, [declaration()])])
  await app.flush()
  const query = { sources: [a, b], target: schema }
  const refs = async () => (await app.backlinks(query)).rows.map(r => [r.ns, r.ref]).sort()
  assert.equal((await refs()).length, 3)

  await app.files.put(await headKey(a, 'main'), JSON.stringify(saved))
  const expected = [[a, idOf(0)], [b, idOf(0)]]
  assert.deepEqual(await refs(), expected)
  await app.flushReverse()
  assert.deepEqual(await refs(), expected)
  await app.compactReverse()
  assert.deepEqual(await refs(), expected)
  assert.equal((await app.backlinks(query)).stats.indexedScopes, 2)
})
