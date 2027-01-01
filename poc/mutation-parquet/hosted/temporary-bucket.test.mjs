import assert from 'node:assert/strict'
import test from 'node:test'
import { digest } from '../shared.mjs'
import { accountApi, temporaryBucket } from './temporary-bucket.mjs'
import { fixtureKeys, trials, followup } from './trials.mjs'
import standard from './worker.mjs'
import tuning from './tune.mjs'

const api = accountApi({ account: 'mock', token: 'test' })
const absent = () => Response.json({ errors: [{ code: 10006 }] }, { status: 404 })

test('only confirmed, matching creates authorize bucket cleanup', async t => {
  let reply
  const calls = []
  t.mock.method(globalThis, 'fetch', async (_, { method }) => {
    calls.push(method)
    return method === 'GET' ? absent() : Response.json(reply)
  })
  for (reply of [{ result: { name: 'fixture' } }, { success: true, result: { name: 'other' } }]) {
    const bucket = await temporaryBucket(api, 'fixture')
    await assert.rejects(bucket.create(), /HTTP 200|creation unconfirmed/)
    await bucket.remove({}, assert.fail)
  }
  assert.deepEqual(calls, ['GET', 'POST', 'GET', 'POST'])
})

test('malformed absence and incomplete inventories are never treated as empty', async t => {
  t.mock.method(globalThis, 'fetch', async url => Response.json({
    success: true, result: url.endsWith('/fixture') ? null : [], result_info: { total_count: 1 },
  }))
  await assert.rejects(temporaryBucket(api, 'fixture'), /HTTP 200/)
  await assert.rejects(api('/r2/buckets/fixture/objects'), /Incomplete inventory/)
})

test('the controller and both Worker routes restrict cleanup to their own campaign', async () => {
  const env = { EXPIRES: Date.now() + 60000, AUTH_HASH: await digest('test') }
  for (const [worker, plan, id] of [[standard, undefined, 'current'], [tuning, trials, 'A0'], [tuning, followup, 'H0']]) {
    env.INLINE = plan === followup
    const deleted = []
    const keys = ['a'.repeat(64) + '.parquet', 'reverse/' + id + '.json']
    const objects = keys.map(key => ({ key }))
    env.FILES = { list: async () => ({ objects }), delete: items => deleted.push(...items) }
    const clear = token => worker.fetch(new Request('https://fixture.test/clear', {
      method: 'POST', headers: { authorization: token },
    }), env)
    assert.equal((await clear('wrong')).status, 403)
    objects.push({ key: 'reverse/' + (plan ? 'current' : 'A0') + '.json' })
    assert.throws(() => fixtureKeys(objects, plan), /unexpected keys/)
    assert.equal((await clear('test')).status, 500)
    assert.deepEqual(deleted, [])
    objects.pop()
    assert.equal((await clear('test')).status, 200)
    assert.deepEqual(deleted, keys)
  }
})
