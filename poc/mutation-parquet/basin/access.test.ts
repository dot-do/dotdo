import assert from 'node:assert/strict'
import test from 'node:test'
import { basinClient } from './access.ts'

const { list, sql } = basinClient('example', 'control', 'query')

test('inventory must contain every named resource before provisioning', async t => {
  const stream = { name: 'versions', id: 'stream-id' }
  const replies = [
    { result: [stream], result_info: { total_count: 1 } },
    { result: [stream], result_info: { total_count: 2 } },
    { result: [{ name: 'incomplete' }] },
  ]
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer control')
    return Response.json({ success: true, ...replies.shift() })
  })
  assert.deepEqual(await list('streams'), [stream])
  await assert.rejects(list('streams'), /incomplete inventory/)
  await assert.rejects(list('streams'), /invalid inventory/)
})

test('SQL polls preserve errors and reject malformed results', async t => {
  const result = { rows: [{ deliveries: 2 }], metrics: { bytes_scanned: 32, files_scanned: 1 } }
  const replies = [
    Response.json({ success: true, result }),
    Response.json({ success: true, result, errors: [{ code: 123 }] }, { status: 403 }),
    new Response('unavailable', { status: 503 }),
    Response.json({ success: true, result: { ...result, rows: [null] } }),
    Response.json({ success: true, result: { rows: [] } }),
  ]
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer query')
    return replies.shift()
  })
  const poll = () => sql('test', 'SELECT COUNT(*) AS deliveries FROM events')
  assert.deepEqual(await poll(), { status: 200, code: null, result })
  assert.deepEqual(await poll(), { status: 403, code: 123, result: null })
  assert.deepEqual(await poll(), { status: 503, code: null, result: null })
  await assert.rejects(poll(), /invalid SQL rows/)
  await assert.rejects(poll(), /invalid SQL metrics/)
})
