import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { start } from './local.mjs'

// Build an ordered source history, including the same IDs in unrelated namespaces.
const namespaces = Array.from({ length: 5 }, (_, i) => 'products.test/shop-' + i)
const branch = 'main'
const initialRef = 'https://schema.org.ai/Dataset'
const replacementRef = 'https://github.com/vercel/next.js'
function source(ns: string, owner: number, offset: number) {
  const index = offset % 300
  const id = 'item-' + owner + '-' + index
  const gen = offset < 450 ? 1 : 2
  const seq = gen === 1 ? offset + 1 : offset - 449
  const deleted = Number(offset >= 400 && offset < 450)
  const content = deleted ? '' : ns + ' · ' + id + ' · revision ' + offset
  const data = JSON.stringify(deleted ? {} : { count: offset, status: index % 2 ? 'open' : 'closed' })
  const h = createHash('sha256')
    .update(data + content)
    .digest()
    .readBigUInt64BE()
    .toString()
  const rels = []
  if (offset < 300) rels.push({ verb: 'type', ref: initialRef, deleted: 0 })
  // Offsets 300–399 change document fields while leaving the older edge intact.
  if (offset >= 400) rels.push({ verb: 'type', ref: initialRef, deleted: 1 })
  if (gen === 2) rels.push({ verb: 'references', ref: replacementRef, deleted: 0 })
  return {
    ns,
    branch,
    obj: 'owner-' + owner,
    gen,
    seq,
    type: index % 2 ? 'Product' : 'Listing',
    id,
    deleted,
    h,
    content,
    data,
    rels,
    act: 'action-' + offset,
    actor: 'fixture',
    step: 1,
    session: 'test',
    source: 'local',
    event: deleted ? 'deleted' : 'updated',
    ts: 1797500000 + offset,
  }
}
const history = namespaces.flatMap((ns) =>
  [0, 1].flatMap((owner) => Array.from({ length: 500 }, (_, i) => source(ns, owner, i)))
)

// The independent model applies each operation once in original commit order.
// It consumes no replay receipts, projector code, routing functions or Parquet.
type Row = Record<string, string | number | null>
function key(table: 'docs' | 'rels', r: Row) {
  return JSON.stringify(
    table === 'docs' ? [r.ns, r.branch, r.id] : [r.ns, r.branch, r.id, r.dir, r.verb, r.ref]
  )
}
const docs = new Map<string, Row>()
const rels = new Map<string, Row>()
for (const {
  ns,
  branch,
  obj,
  type,
  id,
  gen,
  seq,
  deleted,
  h,
  content,
  data,
  act,
  rels: changes,
} of history) {
  const body = JSON.parse(data)
  const doc = {
    ns,
    branch,
    obj,
    type,
    id,
    gen,
    seq,
    deleted,
    h,
    content,
    data,
    act,
    status: body.status ?? null,
    count: body.count ?? null,
  }
  docs.set(key('docs', doc), doc)
  for (const { verb, ref, deleted } of changes) {
    const edge = { ns, branch, type, gen, seq, verb, deleted }
    const outgoing = { ...edge, dir: 'out', id, ref }
    const incoming = { ...edge, dir: 'in', id: ref, ref: id }
    rels.set(key('rels', outgoing), outgoing)
    rels.set(key('rels', incoming), incoming)
  }
}

const deliveries = [...history, ...history.filter((_, i) => i % 10 === 0)]
let seed = 42
for (let i = deliveries.length - 1; i > 0; i--) {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
  const j = Math.floor((seed / 2 ** 32) * (i + 1))
  ;[deliveries[i], deliveries[j]] = [deliveries[j], deliveries[i]]
}
assert.equal(history.length, 5000)
assert.equal(deliveries.length, 5500)
assert.equal(docs.size, 3000)
assert.equal(rels.size, 7000)

const app = await start({ shards: 4, buckets: 4 })
try {
  let accepted = 0
  for (let i = 0; i < deliveries.length; i += 100) {
    const count = await app.ingest(deliveries.slice(i, i + 100))
    assert(typeof count === 'number' && Number.isInteger(count))
    accepted += count
  }
  assert.equal(accepted, history.length)
  await app.flush()
  for (const [table, model] of [
    ['docs', docs],
    ['rels', rels],
  ] as const) {
    for (const includeDeleted of [true, false]) {
      const expected = new Map([...model].filter(([, row]) => includeDeleted || !row.deleted))
      if (!includeDeleted) assert.equal(model.size - expected.size, table === 'docs' ? 500 : 2000)
      for (const ns of namespaces) {
        const { rows } = (await app.read({ ns, branch, table, includeDeleted })) as { rows: Row[] }
        for (const row of rows) {
          assert.equal(row.ns, ns)
          const id = key(table, row)
          assert.deepEqual(row, expected.get(id), 'Mismatched or repeated ' + table + ' row ' + id)
          expected.delete(id)
        }
      }
      assert.equal(expected.size, 0, 'Missing ' + table + ' row ' + expected.keys().next().value)
    }
  }
  console.log('Parity passed for 5,000 mutations and 500 retries across 5 namespaces and 10 owners.')
  console.log('Verified 3,000 documents and 7,000 directed edges with and without tombstones.')
} finally {
  await app.close()
}
