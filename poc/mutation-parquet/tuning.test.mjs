import test from 'node:test'
import assert from 'node:assert/strict'
import { withReceipts } from './hosted/receipt.mjs'
import { digest, headKey } from './shared.mjs'
import { syncReverse, backlinks } from './reverse.mjs'
import { normalizePolicy } from './policy.mjs'
import { start } from './local.mjs'
import { fixture } from './fixture.mjs'

test('inline receipts are scoped, verified, optional and bypassed for an existing index', async () => {
  const ns = 'owner.test', branch = 'main'
  const body = new Uint8Array([0,1,2,3]), name = await digest(body) + '.parquet'
  const file = { name, size: 4, etag: 'test' }
  const receipt = { ns, branch, buckets: 1, reverseEdges: 'global', rels: { 0: file } }
  const commit = { ns, branch, receipt, inline: 'AAECAw==' }
  const key = await headKey(ns, branch)
  let existing = false
  const files = { async get(k) { return k === 'reverse/current.json' ? existing : 'remote' }, async put() {} }
  const viewed = await withReceipts(files, [commit, { ns: 'other', branch }])
  assert.equal(await viewed.get(key), 'remote')
  await viewed.get('reverse/current.json')
  assert.deepEqual(await (await viewed.get(key)).json(), receipt)
  assert.equal(await viewed.get('other'), 'remote')
  const data = await viewed.get(name, { range: { offset: 1, length: 2 }, onlyIf: { etagMatches: 'test' } })
  assert.deepEqual([...new Uint8Array(await data.arrayBuffer())], [1,2])
  await assert.rejects(viewed.get(name, { range: { offset: 1, length: 2 }, onlyIf: { etagMatches: 'bad' } }))
  existing = true
  await viewed.get('reverse/current.json')
  assert.equal(await viewed.get(key), 'remote')
  await assert.rejects(withReceipts(files, [{ ...commit, inline: 'AQECAw==' }]), /corrupt/)
  await assert.rejects(withReceipts(files, [{ ...commit, ns: 'other' }]), /wrong receipt/)
})

test('bounded parallel indexing merges tombstones in scope order with no partial success', async t => {
  const names = ['a.test', 'b.test', 'c.test', 'd.test']
  const policy = normalizePolicy({ defaults: { reverseEdges: 'global' } })
  const app = await start({ policy, shards: 4 })
  t.after(() => app.close())
  const scopes = names.map(ns => ({ ns }))
  const query = { target: 'schema.org.ai/Dataset', sources: names, coalesce: true, maxCoalescedBytes: 256 * 1024 }
  const make = (ns, seq, i, deleted) => ({ ...fixture(ns, seq, { index: i }),
    rels: [{ ref: query.target, verb: 'type', deleted }] })
  await app.ingest(names.flatMap(ns => Array.from({ length: 20 }, (_, i) => make(ns, i+1, i, 0))))
  await app.flush({ deferReverse: true })
  const job = { scopes, coalesce: true, concurrency: 4 }
  // The Miniflare Node proxy consumes a remote stream if .body is accessed.
  const files = { put: app.files.put.bind(app.files), async get(key, options) {
    const f = await app.files.get(key, options)
    if (!options?.range || !f) return f
    const buf = await f.arrayBuffer()
    return { size: f.size, range: f.range, body: true, arrayBuffer: () => buf }
  } }
  await syncReverse(files, policy, job)
  for (const seq of [21, 22, 23]) {
    await app.ingest(names.map(ns => make(ns, seq, 0, seq % 2)))
    await app.flush({ deferReverse: true })
  }
  await assert.rejects(syncReverse(files, policy, { ...job, concurrency: 5 }), /concurrency/)
  await assert.rejects(syncReverse(files, policy, { ...job, scopes: [...scopes, scopes[0]] }), /duplicate/)
  await assert.rejects(syncReverse(files, policy, { ...job, failBeforeCommit: true }), /injected/)
  assert.equal((await app.backlinks(query)).rows.length, 76)
  await syncReverse(files, policy, job)
  const { rows, stats } = await app.backlinks(query)
  assert.equal(rows.length, 76)
  assert.equal(stats.pendingFiles, 0)
  assert.ok(rows.every(r => r.ref !== 'p000000'))
  await assert.rejects(backlinks(files, { ...query, maxCoalescedBytes: 256 * 1024 + 1 }), /invalid coalescing/)
})
