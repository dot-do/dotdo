import assert from 'node:assert/strict'
import { fixture, idOf } from './fixture.mjs'
import { readLocal, start } from './local.mjs'

const ns = 'example.test/public'
const dir = '.local/export'
const inputs = Array.from({ length: 4096 }, (_, i) => fixture(ns, i + 1))
const app = await start({ buckets: 1, persist: '.local/dev' })
try {
  let accepted = 0
  for (let i = 0; i < inputs.length; i += 256) accepted += await app.ingest(inputs.slice(i, i + 256))
  const flushed = await app.flush()
  assert(!flushed.some(result => result.gaps))
  const head = await app.export(dir, ns)
  assert.equal(head.docs[0].rows, inputs.length)
  assert.equal(head.rels[0].rows, inputs.length * 2)

  const queries = {}
  async function read(label, options) {
    const query = { ns, ...options }
    const { rows, stats } = await app.read(query)
    assert.deepEqual(rows, (await readLocal(dir, query)).rows)
    queries[label] = { rows: rows.length, ...stats, gets: stats.ranges + 1, totalBytes: stats.bytes + stats.headBytes }
    return rows
  }

  const sample = inputs[2065]
  const point = await read('point', { where: { id: sample.id }, columns: ['id', 'data'] })
  assert.deepEqual(point, [{ id: sample.id, data: sample.data }])
  assert.deepEqual(await read('miss', { where: { id: idOf(inputs.length) }, columns: ['id', 'data'] }), [])

  const neighbors = (id, dir) => read(dir, { table: 'rels', where: { id, dir, verb: 'near' }, columns: ['ref'] })
  const outgoing = await neighbors(sample.id, 'out')
  assert.deepEqual(outgoing, [{ ref: sample.rels[0].ref }])
  const target = outgoing[0].ref
  const incoming = await neighbors(target, 'in')
  assert.deepEqual(incoming, inputs.filter(r => r.rels[0].ref === target).map(r => ({ ref: r.id })))

  const open = await read('open', { where: { status: 'open' }, columns: ['id', 'count'] })
  const expected = inputs.map(r => ({ id: r.id, ...JSON.parse(r.data) })).filter(r => r.status === 'open')
  assert.deepEqual(open, expected.map(({ id, count }) => ({ id, count })))
  const aggregate = await app.map({ ns, branch: 'main', part: head.docs[0], status: 'open' })
  assert.equal(aggregate.rows, expected.length)
  assert.equal(aggregate.sum, expected.reduce((sum, r) => sum + r.count, 0))

  console.log(JSON.stringify({
    ns, accepted, replayed: inputs.length - accepted, dir, docs: head.docs[0], rels: head.rels[0],
    place: { id: sample.id, ...JSON.parse(point[0].data) }, near: target, incoming: incoming.length,
    openCountSum: aggregate.sum, queries,
  }, null, 2))
} finally {
  await app.close()
}
