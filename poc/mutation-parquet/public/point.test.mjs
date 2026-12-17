import test from 'node:test'
import assert from 'node:assert/strict'
import { encode } from '../projector.mjs'
import { compile, locate, resolve } from './run.mjs'

test('the public compiler preserves exact identity, pins and explicit removals', async () => {
  const row = { id: 'a/../B?#', ns: 'example.test/public', branch: 'main', type: 'Place',
    deleted: 0, data: '{"name":"Visible","detail":"REDACTED"}' }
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
