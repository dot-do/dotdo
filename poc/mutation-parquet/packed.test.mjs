import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { buildWorker } from './build.mjs'
import { fixture } from './fixture.mjs'
import { start } from './local.mjs'
import { localWorker, postJson } from './miniflare.mjs'
import { headKey } from './shared.mjs'

const ns = 'strict.example'
const options = { packed: true, policy: { defaults: { reverseEdges: 'global' } } }
const target = 'schema.org.ai/Dataset'
const query = { sources: [ns], target, verb: 'type' }
const row = (seq, index = seq - 1, deleted = 0) => ({
  ...fixture(ns, seq, { index }), obj: 'owner', id: 'owner:' + index, deleted,
  rels: [{ verb: 'type', ref: target, deleted }],
})

test('strict intake rejects gaps, overlapping or rebatched retries and conflicting bytes', async t => {
  const app = await start(options)
  t.after(() => app.close())
  const batch = [row(1), row(2)]
  await assert.rejects(app.ingest(batch), /ordered Source/)
  await assert.rejects(app.produce([row(2)]), /source gap/)
  assert.equal((await app.produce(batch)).accepted, 2)
  assert.equal((await app.produce(batch)).accepted, 0)
  await assert.rejects(app.produce([row(1)]), /replay conflict/)
  await assert.rejects(app.produce([row(1), row(2, 1, 1)]), /replay conflict/)
  await assert.rejects(app.produce([row(2), row(3)]), /source gap/)
  await assert.rejects(app.produce([{ ...row(3), type: 'Other', id: 'owner:0' }]), /ambiguous/)
  await app.flush()
  assert.deepEqual((await app.pin(ns)).streams, [{ obj: 'owner', gen: 1, high: 2, received: 2 }])
  assert.deepEqual(await app.flush(), [])
})

for (const packed of [false, true]) {
  test((packed ? 'packed' : 'general') + ' rejects malformed Unicode before consuming a position', async t => {
    const app = await start({ ...options, packed })
    t.after(() => app.close())
    const write = packed ? app.produce : app.ingest
    const bad = 'a\ud800b'
    for (const fields of [
      { content: bad }, { act: bad }, { data: '{"name":"' + bad + '"}' },
      { data: JSON.stringify({ status: bad }) },
    ]) await assert.rejects(write([{ ...row(1), ...fields }]), /invalid mutation/)
    const text = 'a\0🌍e\u0301b'
    const fields = { data: JSON.stringify({ status: text }), act: text, content: text }
    await write([{ ...row(1), ...fields }])
    await app.flush()
    const { rows } = await app.read({ ns, columns: ['data', 'act', 'content', 'status'] })
    assert.deepEqual(rows, [{ ...fields, status: text }])
  })
}

test('an oversized batch leaves the source position available for a smaller retry', async t => {
  const app = await start(options)
  t.after(() => app.close())
  // This is under the character limit but over the UTF-8 byte limit.
  const oversized = { ...row(1), content: 'é'.repeat(512 * 1024) }
  await assert.rejects(app.produce([oversized]), /batch budget/)
  assert.equal((await app.produce([row(1)])).accepted, 1)
})

test('a flush bounds the UTF-8 bytes of pending batches and leaves the next batch intact', async t => {
  const app = await start(options)
  t.after(() => app.close())
  const content = 'é'.repeat(480_000)
  for (let seq = 1; seq <= 9; seq++) await app.produce([{ ...row(seq, 0), content }])
  assert.equal((await app.flush())[0].through, 8)
  assert.equal((await app.flush())[0].through, 9)
  assert.deepEqual(await app.flush(), [])
})

test('a repeated publish with no new input leaves the existing checkpoint alone', async t => {
  // Call the writer directly because local.flush() skips writers without pending rows.
  const mf = localWorker({
    script: await buildWorker(import.meta.dirname), r2Buckets: ['FILES'],
    durableObjects: { WRITERS: { className: 'Packed', useSQLite: true } },
  })
  t.after(() => mf.dispose())
  const publish = () => postJson(mf, 'publish?writer=test', { ns, branch: 'main' })
  await postJson(mf, 'ingest?writer=test', [row(1)])
  assert.equal((await publish()).sqlWrites, 1)
  assert.equal((await publish()).sqlWrites, 0)
})

test('a different packed head at the checkpoint position cannot be extended', async t => {
  const app = await start(options)
  t.after(() => app.close())
  await app.produce([row(1)])
  await app.flush()
  const key = await headKey(ns, 'main')
  const head = await app.pin(ns)
  const changed = { ...head, packedHashes: { owner: '0'.repeat(64) } }
  await app.files.put(key, JSON.stringify(changed))
  await app.produce([row(2)])
  await assert.rejects(app.flush(), /packed head/)
  assert.deepEqual(await app.pin(ns), changed)
  await app.files.put(key, JSON.stringify(head))
  assert.equal((await app.flush())[0].through, 2)
})

test('a packed checkpoint can recover only from the published inbox prefix', async t => {
  const persist = await mkdtemp(join(tmpdir(), 'packed-recovery-'))
  let app = await start({ persist, ...options })
  t.after(async () => { await app.close(); await rm(persist, { recursive: true }) })
  await app.produce([row(1)])
  await app.produce([row(2)])
  await app.flush()
  const head = await app.pin(ns)

  // Keep the committed R2 state and replay the source batches into fresh SQLite.
  async function restart() {
    await app.close()
    await rm(join(persist, 'do'), { recursive: true })
    app = await start({ persist, ...options })
  }
  await restart()
  await app.produce([row(1)])
  await assert.rejects(app.flush(), /published prefix/)
  await app.produce([{ ...row(1), obj: 'other', id: 'other:0' }])
  await assert.rejects(app.flush(), /published prefix/)
  await restart()
  // The batch count and both watermarks match, but the second edge was removed.
  await app.produce([row(1)])
  await app.produce([row(2, 1, 1)])
  await assert.rejects(app.flush(), /published prefix/)
  assert.deepEqual(await app.pin(ns), head)
  await restart()
  await app.produce([row(1)])
  await app.produce([row(2)])
  const [recovered] = await app.flush()
  assert.equal(recovered.written, 0)
  assert.equal(recovered.sqlWrites, 1)
  assert.deepEqual(await app.pin(ns), head)
  assert.deepEqual(await app.flush(), [])
})

test('recovery preserves batch boundaries per owner while allowing a different arrival order', async t => {
  const persist = await mkdtemp(join(tmpdir(), 'packed-owners-'))
  let app = await start({ persist, ...options })
  t.after(async () => { await app.close(); await rm(persist, { recursive: true }) })
  const other = { ...row(1), obj: 'other', id: 'other:0' }
  await app.produce([row(1), row(2)])
  await app.produce([other])
  await app.flush()
  await app.produce([row(3)])
  await app.flush()
  const head = await app.pin(ns)
  for (const changed of [true, false]) {
    await app.close()
    await rm(join(persist, 'do'), { recursive: true })
    app = await start({ persist, ...options })
    await app.produce([other])
    const batches = changed ? [[row(1)], [row(2), row(3)]] : [[row(1), row(2)], [row(3)]]
    for (const batch of batches) await app.produce(batch)
    if (changed) await assert.rejects(app.flush(), /published prefix/)
    else assert.equal((await app.flush())[0].written, 0)
    assert.deepEqual(await app.pin(ns), head)
  }
})

test('packed restart, duplicate delivery, compaction and pinned inverse reads keep the same rows', async t => {
  const persist = await mkdtemp(join(tmpdir(), 'packed-'))
  let app = await start({ persist, ...options })
  t.after(async () => { await app.close(); await rm(persist, { recursive: true }) })
  const initial = Array.from({ length: 100 }, (_, i) => row(i + 1))
  assert.equal((await app.produce(initial)).sqlWrites, 3)
  await app.flush()
  const before = await app.pin(ns)
  const edits = [row(101, 0, 1), row(102, 1), row(103, 1, 1)]
  assert.equal((await app.produce(edits)).sqlWrites, 2)
  await assert.rejects(app.flush({ failBeforeHead: true }), /injected failure/)
  await app.close()
  app = await start({ persist, ...options })
  assert.deepEqual(await app.pin(ns), before)
  assert.equal((await app.produce(edits)).accepted, 0)
  const [flush] = await app.flush({ deferReverse: true })
  assert.equal(flush.sqlWrites, 1)
  assert.equal((await app.backlinks(query)).rows.length, 98)
  for (let i = 0; i < 4; i++) {
    await app.produce([row(104 + i, i + 2, 1)])
    const [result] = await app.flush()
    assert.equal(result.compacted, i === 3 ? 2 : 0)
  }
  const head = await app.pin(ns)
  assert.equal(head.streams[0].high, 107)
  assert.equal(head.docs[0].deltas, undefined)
  assert.equal(head.rels[0].deltas, undefined)
  assert.equal((await app.backlinks(query)).rows.length, 94)
  assert.equal((await app.backlinks(query, [before])).rows.length, 100)
  const docs = await app.read({ ns })
  assert.deepEqual(docs.rows.map(r => r.id).sort(), initial.slice(6).map(r => r.id).sort())
  const old = await app.read({ ns, where: { id: 'owner:1' }, includeDeleted: true })
  assert.equal(old.rows[0].seq, 103)
  assert.equal(old.rows[0].deleted, 1)
})
