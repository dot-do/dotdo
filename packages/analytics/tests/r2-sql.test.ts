import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'

import type { OrgId } from '@dotdo/types'

import { Analytics, analyticsQuery, R2SqlEngine } from '../src/index.ts'

const options = {
  accountId: 'a'.repeat(32), bucket: 'lake-test', token: 'local-test',
  namespace: 'dotdo', table: 'versions',
  scope: { tenant: 'shop', ns: 'shop.example/team', branch: 'main', environment: 'test', gen: 4 },
}
const period = { start: new Date(1000), end: new Date(2000) }
const total = { metrics: ['mutations'], period }
const grouped = { metrics: ['mutationsByType'], period }
const metrics = { bytes_scanned: 256, files_scanned: 1 }

// Run the generated SQL over a local fixture. This tests the query's meaning
// independently of an account, HTTP transport and the Cloudflare dialect.
function setup(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`ATTACH DATABASE ':memory:' AS dotdo;
    CREATE TABLE dotdo.versions (
      tenant TEXT, ns TEXT, branch TEXT, environment TEXT, gen INTEGER, obj TEXT, seq INTEGER,
      type TEXT, ts_ms INTEGER, h TEXT, deleted INTEGER
    )`)
  const put = db.prepare('INSERT INTO dotdo.versions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
  const base = { ...options.scope, obj: 'a', seq: 1, type: 'Order', ts_ms: 1000, h: 'digest', deleted: 0 }
  function insert(overrides: Partial<typeof base> = {}) {
    const row = { ...base, ...overrides }
    put.run(...Object.values(row))
  }
  const engine = new R2SqlEngine({
    ...options,
    fetch: async (url, init) => {
      assert.equal(url, `https://api.sql.cloudflarestorage.com/api/v1/accounts/${options.accountId}/basin-sql/query/lake-test`)
      assert(init && typeof init.body === 'string')
      assert.equal(init.method, 'POST')
      assert.equal(init.redirect, 'manual')
      assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer local-test')
      const { query } = JSON.parse(init.body)
      const rows = db.prepare(query).all()
      return Response.json({ success: true, result: { rows, metrics } })
    },
  })
  return { insert, engine }
}

test('counts one change per owner position, including tombstones, within the authorized half-open window', async t => {
  const { insert, engine } = setup(t)
  insert()
  insert()
  insert({ obj: 'b', type: 'Customer' })
  insert({ seq: 2, deleted: 1, h: 'deleted', ts_ms: 1999 })
  for (const mismatch of [
    { tenant: 'other' }, { ns: 'elsewhere' }, { environment: 'live' }, { branch: 'experiment' },
    { gen: 3 }, { ts_ms: 999 }, { ts_ms: 2000 },
  ]) insert({ seq: 3, ...mismatch })
  const result = await engine.query({ ...total, filters: { orgId: 'shop' } })
  assert.deepEqual(result.data, [{ mutations: 3 }])
  assert.deepEqual(result.period, period)
  assert.deepEqual(result.metrics, metrics)
  assert.deepEqual((await engine.query(grouped)).data, [
    { type: 'Customer', mutations: 1 }, { type: 'Order', mutations: 2 },
  ])
})

test('empty history returns zero counts and no groups', async t => {
  const { engine } = setup(t)
  assert.deepEqual((await engine.query(total)).data, [{ mutations: 0 }])
  assert.deepEqual((await engine.query(grouped)).data, [])
})

test('historical queries retain caller filters and reject conflicting organizations', async t => {
  const { engine, insert } = setup(t)
  insert()
  for (const orgId of [undefined, options.scope.tenant as OrgId]) {
    const analytics = new Analytics({ historicalEngine: engine, orgId })
    const query = (orgId: string) => analytics.queryHistorical({ ...total, filters: { orgId } })
    assert.deepEqual((await query('shop')).data, [{ mutations: 1 }])
    await assert.rejects(query('other'), /tenant|organization/)
  }
})

test('one log position cannot silently acquire a different digest or type', async t => {
  const { insert, engine } = setup(t)
  insert()
  insert({ h: 'different' })
  await assert.rejects(engine.query(total), /conflicting mutation/)
  await assert.rejects(engine.query(grouped), /conflicting mutation/)
})

test('invalid configuration and unsupported selectors fail before sending', async () => {
  let calls = 0
  const configured = { ...options, fetch: async () => { calls++; throw Error('unexpected request') } }
  for (const invalid of [
    { token: '' }, { accountId: 'bad' }, { bucket: 'a/../../b' }, { table: 't" JOIN other' },
    { namespace: 'x;y' }, { scope: { ...options.scope, gen: 1.5 } },
    { scope: { ...options.scope, branch: "main' OR '1'='1" } },
  ]) assert.throws(() => new R2SqlEngine({ ...configured, ...invalid }))
  const engine = new R2SqlEngine(configured)
  for (const invalid of [
    { filters: { orgId: 'other' } }, { filters: { branch: 'other' } },
    { groupBy: 'day' as const }, { metrics: ['*'] }, { metrics: ['mutations', 'other'] },
    { period: { start: new Date(NaN), end: period.end } },
    { period: { start: period.start, end: period.start } },
  ]) await assert.rejects(engine.query({ ...total, ...invalid }))
  const query = analyticsQuery().metrics('mutations').period(period.start, period.end).filter('__proto__', 'x')
  await assert.rejects(engine.query(query.build()), /unsupported filter/)
  assert.equal(calls, 0)
})

test('refuses excessive cardinality, malformed counts and HTTP or query errors', async () => {
  const query = async (response: Response, q = total) => new R2SqlEngine({ ...options, fetch: async () => response }).query(q)
  const answer = (rows: unknown[]) => Response.json({ success: true, result: { rows, metrics } })
  const row = { mutations: '15', conflicts: '0' }
  assert.deepEqual((await query(answer([row]))).data, [{ mutations: 15 }])
  await assert.rejects(query(answer(Array(501).fill({ ...row, kind: 'Order' })), grouped), /group count/)
  await assert.rejects(query(answer([{ ...row, mutations: '9007199254740993' }])), /invalid count/)
  await assert.rejects(query(answer([])), /group count/)
  await assert.rejects(query(Response.json({ success: false, result: { rows: [row], metrics } })), /query failed/)
  await assert.rejects(query(new Response('do not disclose', { status: 429 })), /HTTP 429$/)
})
