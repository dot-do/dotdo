import assert from 'node:assert/strict'
import test from 'node:test'
import { withStreams } from './pipeline-streams.mjs'

function trial(t, fault) {
  const original = { name: 'prior', id: 'f'.repeat(32) }
  const inventory = new Map([[original.id, original]])
  const deleted = [], cleanup = {}
  let creates = 0
  t.mock.method(globalThis, 'fetch', async (url, { method, body, redirect }) => {
    assert.equal(redirect, 'error')
    const ok = result => Response.json({ success: true, result })
    if (method === 'POST') {
      const id = (++creates).toString().padStart(32, '0')
      const stream = { ...JSON.parse(body), id, endpoint: 'https://' + id + '.ingest.cloudflare.com' }
      inventory.set(id, stream)
      if (fault === 'lost') throw Error('Lost create response')
      if (fault === 'conflict') return Response.json({ success: false }, { status: 409 })
      if (fault === 'rejected') return Response.json({ success: false })
      if (fault === 'wrong identity') return ok(original)
      return ok(stream)
    }
    if (url.endsWith('?per_page=100')) {
      const total_count = fault === 'incomplete' ? 0 : inventory.size
      return Response.json({ success: true, result: [...inventory.values()], result_info: { total_count } })
    }
    const id = url.split('/').at(-1)
    if (method === 'DELETE') {
      deleted.push(id)
      inventory.delete(id)
      if (fault === 'lost delete') throw Error('Lost delete response')
      return ok({})
    }
    return ok(inventory.get(id))
  })
  const run = (check, count = 1) => withStreams({
    account: 'mock', token: 'fixture', count, http: count === 1, stopped: () => false, cleanup,
  }, check, async () => {})
  return { run, cleanup, deleted, inventory, creates: () => creates }
}

test('the binding trial drains all four temporary streams after a failed measurement without repeating it', async t => {
  const { run, cleanup, deleted } = trial(t)
  let calls = 0
  await assert.rejects(run(streams => {
    calls++
    assert.deepEqual(streams.map(s => s.http.enabled), [false, false, false, false])
    throw Error('Trial failed')
  }, 4), /Trial failed/)
  assert.equal(calls, 1)
  assert.equal(cleanup.streamsAbsent, 4)
  assert.equal(new Set(deleted).size, 4)
  assert(!deleted.includes('f'.repeat(32)))
})

test('lost create and delete replies reconcile inventory without resubmission', async t => {
  const { run, cleanup, creates, deleted } = trial(t, 'lost')
  await assert.rejects(run(assert.fail), /Lost create response/)
  assert.equal(creates(), 1)
  assert.equal(deleted.length, 1)
  assert.equal(cleanup.streamAbsent, true)
  const second = trial(t, 'lost delete')
  await second.run(([stream]) => assert(stream.http.enabled && stream.http.authentication))
  assert.equal(second.deleted.length, 1)
  assert.equal(second.cleanup.streamAbsent, true)
})

test('a conflicting name or a replacement stream cannot be deleted by the trial', async t => {
  for (const [fault, error] of [['conflict', /HTTP 409/], ['rejected', /HTTP 200/], ['wrong identity', /Wrong identity/]]) {
    const conflict = trial(t, fault)
    await assert.rejects(conflict.run(assert.fail), error)
    assert.deepEqual(conflict.deleted, [])
  }
  const { run, inventory, deleted } = trial(t)
  await assert.rejects(run(([stream]) => {
    inventory.set(stream.id, { ...stream, name: 'replacement' })
  }), /Unrecognized cleanup target/)
  assert.deepEqual(deleted, [])
})

test('an inconsistent inventory blocks creation even when total_count is zero', async t => {
  const { run, creates, deleted } = trial(t, 'incomplete')
  await assert.rejects(run(assert.fail), /inventory/)
  assert.equal(creates(), 0)
  assert.deepEqual(deleted, [])
})
