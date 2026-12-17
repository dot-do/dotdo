import assert from 'node:assert/strict'
import test from 'node:test'
import { buildBinding, compare } from './k2.mjs'
import { event } from './k2-fixture.mjs'
import bindingWorker from './k2-binding.mjs'

const auth = { account: 'mock', token: 'secret' }
function fake(fault, width = 100, deletes = []) {
  const existing = { name: 'untouched', id: 'f'.repeat(32) }
  const streams = new Map([[existing.id, existing]])
  const leases = new Map()
  const records = new Map()
  const id = n => n.toString(16).padStart(32, '0')
  let next = 0
  return async (url, { method, body, headers, redirect }) => {
    assert.equal(headers.authorization, 'Bearer secret')
    assert.equal(redirect, 'error')
    const ok = result => Response.json({ success: true, result })
    const { pathname, hostname } = new URL(url)
    if (method === 'DELETE') deletes.push(pathname)
    const input = body && JSON.parse(body)
    if (hostname === 'api.cloudflare.com') {
      if (method === 'GET') return ok([...streams.values()])
      if (method === 'DELETE') {
        const key = pathname.split('/').at(-1)
        assert.notEqual(key, existing.id)
        assert(streams.delete(key))
        return ok({})
      }
      if (fault === 'denied') return Response.json({ success: false, errors: [{ code: 10000, message: auth.token }] }, { status: 403 })
      assert.equal(input.http.authentication, true)
      const key = id(++next)
      const stream = { ...input, id: key, endpoint: 'https://' + key + '.k2.cloudflarestorage.com' }
      streams.set(key, stream)
      records.set(key, [])
      if (fault === 'lost') throw Error('lost response')
      if (fault === 'negative') return Response.json({ success: false })
      if (fault === 'wrong name') return ok({ ...stream, name: 'other' })
      if (fault === 'wrong id') return ok({ ...stream, id: existing.id })
      if (fault === 'redirect') stream.endpoint = 'https://unexpected.invalid'
      return ok(stream)
    }
    const key = hostname.split('.')[0], queue = records.get(key)
    if (method === 'DELETE') {
      if (fault === 'changed after unsubscribe') streams.get(key).name = 'other'
      return ok({})
    }
    if (pathname === '/subscriptions') return ok({ id: id(9) })
    if (pathname === '/produce') {
      if (fault === 'changed before unsubscribe') streams.get(key).name = 'other'
      if (fault?.startsWith('changed')) throw Error('Stop trial')
      assert.equal(input.records.length, width)
      queue.push(...input.records.map(r => ({ ...r, timestamp_ms: Date.now() })))
      return ok()
    }
    if (pathname.endsWith('/consume')) {
      assert(!leases.has(key))
      if (!queue.length) return ok({ batch_id: null, records: [] })
      const batch = queue.splice(0, Math.min(67, input.max_records))
      if (fault === 'order') batch.reverse()
      leases.set(key, id(8))
      return ok({ batch_id: id(8), records: batch })
    }
    assert(pathname.endsWith('/batches/' + leases.get(key) + '/ack'))
    assert(leases.delete(key))
    return ok({})
  }
}

test('5000 exactly 700-byte JSON fixtures', () => {
  for (let n = 0; n < 5000; n++) assert.equal(Buffer.byteLength(JSON.stringify(event(n, Date.now()))), 700)
})
test('standalone producer permission probe sends one batch and no subscription requests', async () => {
  const result = await compare({ ...auth, checkProduce: true }, fake())
  assert(result.ok && result.runs[0].cleanup.absent)
  assert.equal(result.runs[0].accepted, 100)
  assert.equal(result.http['produce 200'], 1)
  assert.equal(result.http['subscribe 200'], undefined)
})
for (const width of [100, 500]) test('serial and sharded HTTP at ' + width + ' rows check partial leases and cleanup', async () => {
  const result = await compare({ ...auth, width }, fake(undefined, width))
  assert(result.ok)
  assert.equal(result.width, width)
  assert.deepEqual(result.runs.map(r => r.cleanup.deleted), [1, 4])
  for (const r of result.runs) {
    assert.equal(r.verified, 5000)
    assert.equal(r.acked, 5000)
    assert.equal(r.latencyMs.produce.samples, 5000 / width)
    assert(r.latencyMs.ack.samples > r.latencyMs.produce.samples)
    assert.equal(r.latencyMs.sentToRead.samples, 5000)
    assert(r.cleanup.absent)
  }
})
for (const fault of ['denied', 'lost', 'redirect', 'order']) test('fail closed on ' + fault, async () => {
  const result = await compare(auth, fake(fault))
  assert(!result.ok && !JSON.stringify(result).includes('secret'))
  assert.equal(result.runs[0].acked, 0)
  assert(result.runs[0].cleanup.absent)
  if (fault === 'denied') assert.deepEqual(result.failures, [{ label: 'create', status: 403, codes: [10000] }])
  if (fault === 'redirect') assert.equal(result.http['subscribe 200'], undefined)
})

test('a rejected or mismatched create reply never authorizes deletion by name', async () => {
  for (const fault of ['negative', 'wrong name', 'wrong id', 'lost']) {
    const deletes = []
    const result = await compare(auth, fake(fault, 100, deletes))
    assert(!result.ok)
    assert.deepEqual(deletes, fault === 'lost' ? ['/client/v4/accounts/mock/k2/streams/' + '1'.padStart(32, '0')] : [], fault)
  }
})

test('cleanup rechecks the stream identity before each subscription and stream delete', async () => {
  for (const fault of ['changed before unsubscribe', 'changed after unsubscribe']) {
    const deletes = []
    const result = await compare(auth, fake(fault, 100, deletes))
    assert(!result.ok && !result.runs[0].cleanup.absent)
    assert.deepEqual(deletes, fault === 'changed after unsubscribe' ? ['/subscriptions/' + '9'.padStart(32, '0')] : [], fault)
  }
})

for (const width of [100, 500]) test('binding-only trials match ' + width + ' rows per send over fixed lanes', async () => {
  const script = await buildBinding(width)
  const { default: worker } = await import('data:text/javascript,' + encodeURIComponent(script))
  for (const [streams, lanes] of [[1, 1], [1, 4], [4, 4]]) {
    const ids = new Set()
    let active = 0, max = 0
    const env = {}
    for (let i = 0; i < streams; i++) env['STREAM' + i] = { async send(records) {
      assert.equal(records.length, width)
      for (const { content } of records) {
        assert.equal(content.byteLength, 700)
        const { id, sentMs } = JSON.parse(new TextDecoder().decode(content))
        const n = Number(id.split(':')[1])
        assert.equal(Math.floor(n / width) % streams, i)
        assert.deepEqual(content, new TextEncoder().encode(JSON.stringify(event(n, sentMs))))
        ids.add(id)
      }
      max = Math.max(max, ++active)
      await Promise.resolve()
      active--
      return { success: true }
    } }
    const result = await (await worker.fetch({ url: 'https://mock/' + streams + '/' + lanes }, env)).json()
    assert.equal(result.accepted, 5000)
    assert.equal(result.sendMs.samples, 5000 / width)
    assert.equal(ids.size, 5000)
    assert.equal(max, lanes)
  }
})
test('stop after a negative binding receipt', async () => {
  const result = await (await bindingWorker.fetch({ url: 'https://mock/1/1' }, {
    STREAM0: { send: async () => ({ success: false, error: { code: 10210, retryable: false } }) },
  })).json()
  assert.equal(result.accepted, 0)
  assert.equal(result.failure.code, 10210)
})
