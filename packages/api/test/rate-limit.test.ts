import assert from 'node:assert/strict'
import test from 'node:test'
import { Hono, rateLimit, type RateLimitOptions, type RateLimitStore } from '../src/index.ts'

function app(options: RateLimitOptions) {
  return new Hono().use(rateLimit(options)).get('/', c => c.text('ok'))
}

test('local windows start with each IP and reset at the exact deadline', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 500 })
  const api = app({ max: 1, windowMs: 2000 })
  const request = (ip: string) => api.request('/', { headers: { 'CF-Connecting-IP': ip } })
  const first = await request('a')
  assert.equal(first.status, 200)
  assert.equal(first.headers.get('X-RateLimit-Limit'), '1')
  assert.equal(first.headers.get('X-RateLimit-Remaining'), '0')
  assert.equal(first.headers.get('X-RateLimit-Reset'), '3')

  t.mock.timers.tick(1999)
  assert.equal((await request('b')).status, 200)
  const blocked = await request('a')
  assert.equal(blocked.status, 429)
  assert.equal((await blocked.json() as { retryAfter: number }).retryAfter, 1)

  t.mock.timers.tick(1)
  assert.equal((await request('a')).status, 200)
  assert.equal((await request('b')).status, 429)
})

test('apps sharing a store count concurrent requests once and expire at a common boundary', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 500 })
  const counts = new Map<string, number>()
  const ttls: number[] = []
  const store: RateLimitStore = {
    async get(key) { return counts.get(key) ?? 0 },
    async set(key, value, ttlMs) {
      counts.set(key, value)
      ttls.push(ttlMs)
    },
  }
  const options = { max: 2, windowMs: 2000, keyFn: () => 'shared', store }
  const a = app(options)
  const b = app(options)
  const [first, second] = await Promise.all([a.request('/'), b.request('/')])
  assert.equal(first.headers.get('X-RateLimit-Remaining'), '1')
  assert.equal(second.headers.get('X-RateLimit-Remaining'), '0')
  assert.deepEqual([...counts.values()], [2])
  assert.deepEqual(ttls, [1500, 1500])

  t.mock.timers.tick(800)
  const blocked = await b.request('/', { headers: { 'CF-Connecting-IP': 'another-ip' } })
  assert.equal(blocked.status, 429)
  assert.equal(blocked.headers.get('X-RateLimit-Reset'), '2')
  assert.equal((await blocked.json() as { retryAfter: number }).retryAfter, 1)
  assert.equal(ttls.at(-1), 700)

  // The old entry may still exist if the backing store expires records lazily.
  t.mock.timers.tick(700)
  assert.equal((await a.request('/')).status, 200)
  assert.deepEqual([...counts.values()], [3, 1])
})

test('a failed write reaches the app and does not poison the next queued request', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  let writes = 0
  const api = app({
    max: 1,
    windowMs: 2000,
    store: {
      async get() { return 0 },
      async set() {
        if (++writes === 1) throw new Error('unavailable')
      },
    },
  })
  api.onError((error, c) => c.text(error.message, 503))
  const [failed, retried] = await Promise.all([api.request('/'), api.request('/')])
  assert.equal(failed.status, 503)
  assert.equal(await failed.text(), 'unavailable')
  assert.equal(retried.status, 200)
  assert.equal(writes, 2)
})
