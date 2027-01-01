import assert from 'node:assert/strict'
import { fixture } from './fixture.mjs'
import { start } from './local.mjs'

// Local R2 intake only. The file notifications and independent owner head are synthetic.
// A batch commits independently. On a bad line, replay the repaired file from the start.
async function deliver(app, key) {
  const file = await app.files.get(key)
  assert.ok(file, `Missing input ${key}`)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let pending = '', accepted = 0
  const batch = []
  function append(line) {
    assert.ok(Buffer.byteLength(line) <= 1 << 20, 'oversized mutation')
    batch.push(JSON.parse(line))
  }
  for await (const bytes of file.body) {
    pending += decoder.decode(bytes, { stream: true })
    let end
    while ((end = pending.indexOf('\n')) !== -1) {
      append(pending.slice(0, end))
      pending = pending.slice(end + 1)
      if (batch.length === 100) accepted += await app.ingest(batch.splice(0))
    }
    assert.ok(Buffer.byteLength(pending) <= 1 << 20, 'oversized mutation')
  }
  pending += decoder.decode()
  if (pending) append(pending)
  if (batch.length) accepted += await app.ingest(batch)
  return accepted
}

const ns = 'example.test/acme'
const mutation = seq => fixture(ns, seq, { index: (seq - 1) % 180 })
const owner = mutation(380)
const app = await start()
try {
  await app.files.put('oversized', JSON.stringify({ ...mutation(1), content: 'é'.repeat(512 * 1024) }))
  await assert.rejects(deliver(app, 'oversized'), /oversized mutation/)
  // Small deterministic fixtures. The fourth file is deliberately absent from the first delivery.
  for (const [key, from, to] of [['bad', 1, 120], ['first', 1, 120], ['middle', 121, 240],
                                 ['newest', 241, 360], ['tail', 361, owner.seq]]) {
    const lines = Array.from({ length: to - from + 1 }, (_, i) => mutation(from + i))
    if (key === 'bad') lines[109].gen = 'invalid'
    await app.files.put(key, lines.map(row => JSON.stringify(row)).join('\n') + '\n')
  }
  await assert.rejects(deliver(app, 'bad'), /invalid log position/)
  assert.equal(await deliver(app, 'first'), 20) // First 100 were already durable.
  assert.equal(await deliver(app, 'newest'), 120)
  assert.equal(await deliver(app, 'newest'), 0)
  const [blocked] = await app.flush()
  assert.deepEqual(blocked.gaps, [{ obj: owner.obj, gen: owner.gen, high: 360, received: 240 }])
  await assert.rejects(app.pin(ns), /no published namespace/)
  assert.equal(await deliver(app, 'middle'), 120)
  await app.flush()

  // A contiguous prefix cannot detect a missing suffix without the source's watermark.
  async function missingTail() {
    const head = await app.pin(ns)
    const stream = head.streams.find(s => s.obj === owner.obj && s.gen === owner.gen)
    assert.equal(stream.received, stream.high)
    return owner.seq - stream.high
  }
  assert.equal(await missingTail(), 20)
  assert.equal(await deliver(app, 'tail'), 20)
  await app.flush()
  assert.equal(await missingTail(), 0)

  // The most recent cycle contains exactly one update per key, including one edge per doc.
  const latest = Array.from({ length: 180 }, (_, i) => mutation(owner.seq - 179 + i))
  const bySeq = (a, b) => a.seq - b.seq
  const docs = await app.read({ ns, columns: ['seq', 'id', 'data', 'content', 'h'] })
  assert.deepEqual(docs.rows.sort(bySeq), latest.map(({ seq, id, data, content, h }) => ({ seq, id, data, content, h })))
  for (const dir of ['out', 'in']) {
    const edges = await app.read({ ns, table: 'rels', where: { dir }, columns: ['seq', 'id', 'verb', 'ref'] })
    assert.deepEqual(edges.rows.sort(bySeq), latest.map(({ seq, id, rels: [{ verb, ref }] }) =>
      dir === 'out' ? { seq, id, verb, ref } : { seq, id: ref, verb, ref: id }))
  }
  console.log('Local replay passed. Recovered a bad batch, a 120-row gap and a 20-row missing tail. Verified 180 docs and 360 directed edges.')
} finally {
  await app.close()
}
