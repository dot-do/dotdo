import assert from 'node:assert/strict'
import test from 'node:test'
import { gzipSync } from 'node:zlib'
import { event } from '../transport/k2-fixture.mjs'
import { pack, unpack, limits } from './codec.mjs'

const input = [0, 1, 2].map(i => event(i, 1797514437512 + i))
input[0].content = 'A\u0000"é🌊'
input[1].content = ''
input[1].deleted = 1
input[1].h = '18446744073709551615'
input[2].rels = '[ { "verb" : "a", "ref": "B", "deleted": 1 } ]'

test('exact member order, Unicode, integer strings, tombstones and nested JSON whitespace survive', async () => {
  for (const v of [1, 2, 3, 4]) {
    const record = await pack(input, v)
    const recovered = await unpack({ ...JSON.parse(JSON.stringify(record)), extraMetadata: true })
    assert.equal(JSON.stringify(recovered), JSON.stringify(input))
  }
})

test('reject scope mixing, sequence gaps, missing or extra fields and oversize batches', async () => {
  for (const change of [{ obj: 's9' }, { branch: 'dev' }, { ns: 'x' }, { gen: 3 }, { seq: 5 }, { h: 0 }, { extra: 1 }]) {
    await assert.rejects(pack([input[0], { ...input[1], ...change }]))
  }
  await assert.rejects(pack(Array(101).fill(input[0])))
  await assert.rejects(pack([{ ...input[0], content: '雪'.repeat(30000) }]), /oversized envelope/)
})

test('reject corrupt framing, invalid versions, truncated gzip and excessive inflation', async () => {
  const record = await pack(input)
  for (const change of [{ v: 5 }, { n: 2 }, { c: record.c.slice(1) }, { c: record.c + 'a' },
    { p: '!' }, { p: record.p.slice(0, -12) }]) await assert.rejects(unpack({ ...record, ...change }))
  const p = gzipSync('x'.repeat(limits.decoded + 1)).toString('base64')
  await assert.rejects(unpack({ ...record, p }), /oversized compressed/)
})
