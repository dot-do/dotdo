import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { fixture } from './fixture.mjs'
import { start } from './local.mjs'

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
  await app.produce([row(1)])
  await app.produce([row(2)])
  const [recovered] = await app.flush()
  assert.equal(recovered.written, 0)
  assert.deepEqual(await app.pin(ns), head)
  assert.deepEqual(await app.flush(), [])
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
  assert.equal((await app.produce(edits)).sqlWrites, 1)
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

test('pruneArchived (gcMode: delete) enforces R-3, monotonic rows, replay rejection, and lost-checkpoint recovery', async t => {
  const { build } = await import('esbuild')
  const { Miniflare } = await import('miniflare')
  const persist = await mkdtemp(join(tmpdir(), 'packed-prune-'))
  t.after(() => rm(persist, { recursive: true, force: true }))
  const workerSource = `
    export { Packed } from './packed-projector.mjs'
    export default {
      async fetch(request, env) {
        return env.WRITERS.getByName('w').fetch(request)
      }
    }
  `
  const bundle = await build({
    stdin: { contents: workerSource, resolveDir: import.meta.dirname },
    bundle: true, format: 'esm', write: false, target: 'es2022',
  })
  const startWriter = async () => {
    const mf = new Miniflare({
      host: '127.0.0.1', port: 0, cf: false, modules: true, compatibilityDate: '2026-07-01',
      script: bundle.outputFiles[0].text,
      bindings: { GC_MODE: 'delete' },
      durableObjects: { WRITERS: { className: 'Packed', useSQLite: true } },
      durableObjectsPersist: join(persist, 'do'),
      r2Persist: join(persist, 'r2'),
      r2Buckets: ['FILES'],
    })
    await mf.ready
    return mf
  }
  let mf = await startWriter()
  t.after(async () => { await mf?.dispose() })
  const call = async (path, body) => {
    const res = await mf.dispatchFetch('http://local.test' + path, {
      method: 'POST', body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    let json
    try { json = JSON.parse(text) } catch { throw new Error(text || res.statusText) }
    if (!res.ok) throw new Error(json.error || text || res.statusText)
    return json
  }
  const makeBatch = (obj, startSeq, count) =>
    Array.from({ length: count }, (_, i) => ({
      ...row(startSeq + i, startSeq + i - 1, 0), obj, id: obj + ':' + (startSeq + i - 1),
    }))

  // Batch 1: a 1..10, Batch 2: a 11..20, Batch 3: b 1..10
  assert.equal((await call('/ingest', makeBatch('a', 1, 10))).sqlWrites, 3)
  assert.equal((await call('/ingest', makeBatch('a', 11, 10))).sqlWrites, 2)
  assert.equal((await call('/ingest', makeBatch('b', 1, 10))).sqlWrites, 2)

  // R-3: Never prune unpublished rows even if confirmedSeq is high.
  assert.deepEqual(await call('/prune', { confirmedSeq: 999 }), { prunedBatches: 0, prunedRows: 0, sqlWrites: 0 })

  // Invalid confirmedSeq fails closed.
  await assert.rejects(call('/prune', { confirmedSeq: -1 }), /invalid confirmedSeq/)
  await assert.rejects(call('/prune', { confirmedSeq: 1.5 }), /invalid confirmedSeq/)

  // Publish all 3 batches (rows 1..3).
  const pub1 = await call('/publish', { ns, branch: 'main', includeReceipt: true })
  assert.equal(pub1.through, 3)
  assert.ok(typeof pub1.inline === 'string' && pub1.inline.length > 0)

  // Partial batch boundary: confirmedSeq=15 prunes a:1..10 and b:1..10, keeps a:11..20!
  const p1 = await call('/prune', { confirmedSeq: 15 })
  assert.equal(p1.prunedBatches, 2)
  assert.equal(p1.prunedRows, 20)

  // Per-owner map pruning: confirm a up to 20.
  const p2 = await call('/prune', { confirmedSeq: { a: 20 } })
  assert.equal(p2.prunedBatches, 1)
  assert.equal(p2.prunedRows, 10)

  // Inbox is now completely empty, yet next append MUST use row 4 (monotonic) and seq 21!
  await assert.rejects(call('/ingest', makeBatch('a', 1, 10)), /gap or overlapping/)
  await assert.rejects(call('/ingest', makeBatch('a', 11, 10)), /gap or overlapping/)
  assert.equal((await call('/ingest', makeBatch('a', 21, 10))).sqlWrites, 2)

  // Restart DO to exercise cold cache-miss unpacking path (no validate()) and ensure monotonic row survived!
  await mf.dispose()
  mf = await startWriter()
  const pub2 = await call('/publish', { ns, branch: 'main' })
  assert.equal(pub2.through, 4)
  assert.equal(pub2.written, 2)

  // Prune row 4 and confirm idempotency of repeated prune calls.
  const p3 = await call('/prune', { confirmedSeq: 30 })
  assert.equal(p3.prunedBatches, 1)
  assert.equal(p3.prunedRows, 10)
  assert.equal((await call('/prune', { confirmedSeq: 30 })).prunedBatches, 0)

  // Next batch starts at row 5, seq 31.
  await call('/ingest', makeBatch('a', 31, 5))
  const pub3 = await call('/publish', { ns, branch: 'main' })
  assert.equal(pub3.through, 5)
})

test('publish decouples R2 I/O from blockConcurrencyWhile and serializes concurrent publishes', async t => {
  const { build } = await import('esbuild')
  const { Miniflare } = await import('miniflare')
  const workerSource = `
    import { Packed } from './packed-projector.mjs'
    export class SlowPacked extends Packed {
      constructor(ctx, env) {
        super(ctx, env)
        const base = env.FILES
        this.files = {
          get: (...args) => base.get(...args),
          put: async (...args) => {
            await new Promise(r => setTimeout(r, 80))
            return base.put(...args)
          },
        }
      }
    }
    export default {
      async fetch(request, env) {
        return env.WRITERS.getByName('w').fetch(request)
      }
    }
  `
  const bundle = await build({
    stdin: { contents: workerSource, resolveDir: import.meta.dirname },
    bundle: true, format: 'esm', write: false, target: 'es2022',
  })
  const mf = new Miniflare({
    host: '127.0.0.1', port: 0, cf: false, modules: true, compatibilityDate: '2026-07-01',
    script: bundle.outputFiles[0].text,
    durableObjects: { WRITERS: { className: 'SlowPacked', useSQLite: true } },
    r2Buckets: ['FILES'],
  })
  await mf.ready
  t.after(() => mf.dispose())
  const call = async (path, body) => {
    const res = await mf.dispatchFetch('http://local.test' + path, {
      method: 'POST', body: JSON.stringify(body),
    })
    const json = await res.json()
    if (!res.ok) throw new Error(json.error || res.statusText)
    return json
  }
  const makeBatch = (obj, startSeq, count) =>
    Array.from({ length: count }, (_, i) => ({
      ...row(startSeq + i, startSeq + i - 1, 0), obj, id: obj + ':' + (startSeq + i - 1),
    }))

  await call('/ingest', makeBatch('o', 1, 10))
  const pubStart = performance.now()
  const pub1 = call('/publish', { ns, branch: 'main' })
  // Give pub1 a moment to enter R2 PUT delay, then send concurrent /ingest and second /publish.
  await new Promise(r => setTimeout(r, 20))
  const ingestStart = performance.now()
  const ing = await call('/ingest', makeBatch('o', 11, 10))
  const ingestMs = performance.now() - ingestStart
  const pub2 = call('/publish', { ns, branch: 'main' })
  const [r1, r2] = await Promise.all([pub1, pub2])
  const totalPubMs = performance.now() - pubStart

  assert.equal(ing.accepted, 10)
  // Intake MUST finish well before the ~80-160 ms R2 PUT delay completes!
  assert.ok(ingestMs < totalPubMs / 2, `intake blocked on publish: ingestMs=${ingestMs} totalPubMs=${totalPubMs}`)
  assert.equal(r1.through, 1)
  assert.equal(r2.through, 2)
  // Verify exact rows in R2 head after concurrent publishes.
  const files = await mf.getR2Bucket('FILES')
  const { headKey } = await import('./shared.mjs')
  const head = await (await files.get(await headKey(ns, 'main'))).json()
  assert.equal(head.packedThrough, 2)
  assert.deepEqual(head.streams, [{ obj: 'o', gen: 1, high: 20, received: 20 }])
  t.diagnostic(JSON.stringify({ ingestMs: +ingestMs.toFixed(2), totalPubMs: +totalPubMs.toFixed(2) }))
})

test('epoch-drop GC bills 0 DROP TABLE rows, enforces strict R-3 across restarts, and coalesces sparse owners', async t => {
  const { build } = await import('esbuild')
  const { Miniflare } = await import('miniflare')
  const persist = await mkdtemp(join(tmpdir(), 'packed-epoch-'))
  t.after(() => rm(persist, { recursive: true, force: true }))
  const workerSource = `
    export { Packed } from './packed-projector.mjs'
    export default {
      async fetch(request, env) {
        return env.WRITERS.getByName('w').fetch(request)
      }
    }
  `
  const bundle = await build({
    stdin: { contents: workerSource, resolveDir: import.meta.dirname },
    bundle: true, format: 'esm', write: false, target: 'es2022',
  })
  const startWriter = async (extraBindings = {}) => {
    const mf = new Miniflare({
      host: '127.0.0.1', port: 0, cf: false, modules: true, compatibilityDate: '2026-07-01',
      script: bundle.outputFiles[0].text,
      bindings: { EPOCH_MAX_BATCHES: 2, ...extraBindings },
      durableObjects: { WRITERS: { className: 'Packed', useSQLite: true } },
      durableObjectsPersist: join(persist, 'do'),
      r2Persist: join(persist, 'r2'),
      r2Buckets: ['FILES'],
    })
    await mf.ready
    return mf
  }
  let mf = await startWriter()
  t.after(async () => { await mf?.dispose() })
  const call = async (path, body) => {
    const res = await mf.dispatchFetch('http://local.test' + path, {
      method: body === undefined ? 'GET' : 'POST',
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    let json
    try { json = JSON.parse(text) } catch { throw new Error(text || res.statusText) }
    if (!res.ok) throw new Error(json.error || text || res.statusText)
    return json
  }
  const makeBatch = (obj, startSeq, count) =>
    Array.from({ length: count }, (_, i) => ({
      ...row(startSeq + i, startSeq + i - 1, 0), obj, id: obj + ':' + (startSeq + i - 1),
    }))

  // Epoch 1: a:1..10 (cold: checkpoint + epochs + inbox_e1 = 3), b:1..10 (steady state = 1!)
  const i1 = await call('/ingest', makeBatch('a', 1, 10))
  assert.equal(i1.sqlWrites, 3)
  assert.equal(i1.epoch, 1)
  const i2 = await call('/ingest', makeBatch('b', 1, 10))
  assert.equal(i2.sqlWrites, 1)
  assert.equal(i2.epoch, 1)

  // Replay check across active epoch without secondary index.
  assert.equal((await call('/ingest', makeBatch('a', 1, 10))).accepted, 0)

  // Epoch 2 auto-rotates at epochMaxBatches=2: a:11..20, a:21..30.
  const i3 = await call('/ingest', makeBatch('a', 11, 10))
  assert.equal(i3.epoch, 2)
  const i4 = await call('/ingest', makeBatch('a', 21, 10))
  assert.equal(i4.sqlWrites, 1)
  assert.equal(i4.epoch, 2)

  // Explicit rotateEpoch() seals epoch 2.
  const rot = await call('/rotate', {})
  assert.equal(rot.rotated, true)
  assert.equal(rot.sealedEpoch, 2)
  assert.equal(rot.nextEpoch, 3)

  // R-3 check 1: NEVER drop unpublished epochs even with high confirmedSeq!
  assert.deepEqual(await call('/prune', { confirmedSeq: 999 }), {
    prunedBatches: 0, prunedRows: 0, droppedEpochs: 0, dropWrites: 0, sqlWrites: 0,
  })

  // Publish all 4 batches.
  const pub1 = await call('/publish', { ns, branch: 'main' })
  assert.equal(pub1.through, 4)

  // Restart before partial confirmation to verify cold-start epoch index recovery.
  await mf.dispose()
  mf = await startWriter()

  // R-3 check 2: confirmedSeq=15 drops epoch 1 (max_seq=10 <= 15) and MUST retain epoch 2 (max_seq=30 > 15)!
  const p1 = await call('/prune', { confirmedSeq: 15 })
  assert.equal(p1.droppedEpochs, 1)
  assert.equal(p1.prunedBatches, 2)
  assert.equal(p1.prunedRows, 20)
  assert.equal(p1.dropWrites, 0)

  // Verify replay of dropped epoch 1 is rejected and epoch 2 is still intact & replayable.
  await assert.rejects(call('/ingest', makeBatch('a', 1, 10)), /gap or overlapping/)
  await assert.rejects(call('/ingest', makeBatch('b', 1, 10)), /gap or overlapping/)
  assert.equal((await call('/ingest', makeBatch('a', 11, 10))).accepted, 0)

  // Confirm per-owner map with b absent does not drop epoch 2 (a:11..30); confirming a:30 drops epoch 2!
  const p2 = await call('/prune', { confirmedSeq: { a: 25 } })
  assert.equal(p2.droppedEpochs, 0)
  const p3 = await call('/prune', { confirmedSeq: { a: 30 } })
  assert.equal(p3.droppedEpochs, 1)
  assert.equal(p3.dropWrites, 0)
  assert.equal(p3.prunedBatches, 2)
  assert.equal(p3.prunedRows, 20)

  // Restart after ALL epochs dropped -> next epoch MUST be >= 3 and row MUST be >= 5!
  await mf.dispose()
  mf = await startWriter({ COALESCE_MS: 20, MAX_BATCH_ROWS: 10 })
  const c1 = call('/coalesce', makeBatch('c', 1, 2))
  const c2 = call('/coalesce', makeBatch('c', 3, 3))
  const [rc1, rc2] = await Promise.all([c1, c2])
  assert.equal(rc1.coalesced, true)
  assert.equal(rc1.batchSize, 5)
  assert.equal(rc2.batchSize, 5)
  const meta = await call('/epochs')
  assert.equal(meta.gcMode, 'epoch-drop')
  assert.equal(meta.activeEpoch, 3)
  assert.equal(meta.epochs.filter(e => e.state === 'dropped').length, 2)
  const pub2 = await call('/publish', { ns, branch: 'main' })
  assert.equal(pub2.through, 5)
})
