import test from 'node:test'
import assert from 'node:assert/strict'
import { encode } from '../projector.mjs'
import { publicPlaces } from './places.mjs'
import { compile, locate, resolve } from './run.mjs'

const row = { id: 'a/../B?#', ns: 'example.test/public', branch: 'main', type: 'Place',
  deleted: 0, data: '{"name":"Visible","detail":"REDACTED"}' }

test('the public compiler preserves exact identity, pins and explicit removals', async () => {
  const files = new Map(), base = encode([row, { ...row, id: 'cold' }])
  async function manifest(edits) {
    const pin = await compile([base, ...(edits ? [encode(edits)] : [])], new Set([row.id]), files)
    const { hot, pages } = JSON.parse(files.get(pin))
    return { hot: new Map(hot), pages }
  }
  const a = await manifest(), b = await manifest([{ ...row, deleted: 1 }, { ...row, id: 'cold', type: 'Internal' }])
  const get = (m, id) => resolve(m, id, files.get(locate(m, id)))
  assert.deepEqual(get(a, row.id), { id: row.id, name: 'Visible' })
  assert.equal(get(a, 'B'), null)
  assert.equal(get(b, row.id), null)
  assert.equal(get(b, 'cold'), null)
  assert.throws(() => resolve(a, 'cold', '[]'), /digest/)
  assert(![...files.values()].some(v => v.includes('REDACTED')))
})

test('an export pin requires every row to belong to its public scope', async () => {
  for (const mismatch of [{ ns: 'private' }, { branch: 'draft' }]) {
    const mixed = encode([row, { ...row, ...mismatch, data: '{"name":"Hidden"}' }])
    assert.deepEqual(await publicPlaces([[mixed]]), [{ id: row.id, name: 'Visible' }])
    await assert.rejects(publicPlaces([[mixed]], { pinned: true }), /Wrong scope/)
  }
})

test('only ordered deltas can replace an ID, including a withdrawn ID', async () => {
  const removed = { ...row, deleted: 1 }
  const base = encode([row]), delta = encode([removed])
  assert.deepEqual(await publicPlaces([[base, delta]], { pinned: true }), [])
  await assert.rejects(publicPlaces([[base], [delta]]), /Overlapping inputs/)
  await assert.rejects(compile([encode([row, removed])], new Set(), new Map()), /Duplicate ID/)
})
