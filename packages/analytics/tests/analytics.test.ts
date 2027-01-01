import assert from 'node:assert/strict'
import test from 'node:test'

import type { OrgId } from '@dotdo/types'

import { Analytics, analyticsQuery, type AnalyticsQuery, type MaterializedView, type QueryEngine } from '../src/index.ts'

const period = { start: new Date(1000), end: new Date(2000) }
const query = { metrics: ['count'], period }
const orgId = 'shop' as OrgId

function countsView(refreshInterval = 1000): MaterializedView {
  return { name: 'counts', query, refreshInterval }
}

function fixture(scope: { orgId?: OrgId, doId?: string } = {}) {
  const calls: AnalyticsQuery[] = []
  const engine: QueryEngine = {
    capabilities() { throw Error('Unexpected capability query') },
    async query(q) {
      calls.push(q)
      return { data: [{ count: calls.length }], period: q.period, computedAt: new Date() }
    },
  }
  return { analytics: new Analytics({ ...scope, realtimeEngine: engine, historicalEngine: engine }), calls, engine }
}

test('both engines preserve caller filters and enforce their configured scope', async () => {
  const { analytics, calls } = fixture({ orgId, doId: 'worker' })
  const input = { ...query, filters: { user: 'a' } }
  await analytics.query(input)
  await analytics.queryHistorical(input)
  assert.deepEqual(input.filters, { user: 'a' })
  assert.deepEqual(calls.map(q => q.filters), [{ user: 'a', orgId, doId: 'worker' }, { user: 'a', orgId }])
  await assert.rejects(analytics.query({ ...query, filters: { orgId: 'other' } }), /organization/)
  await assert.rejects(analytics.query({ ...query, filters: { doId: 'other' } }), /doId/)
  assert.equal(calls.length, 2)

  const unbound = fixture()
  const filters = { orgId, doId: 'worker' }
  await unbound.analytics.query({ ...query, filters })
  assert.deepEqual(unbound.calls[0].filters, filters)
})

test('usage and multi-metric reads return zero for missing values and reject malformed counts', async t => {
  const { analytics, engine } = fixture()
  assert.deepEqual(await analytics.getMetrics(['count', 'missing'], period), { count: 1, missing: 0 })
  assert.equal(await analytics.getUsage('missing', period), 0)
  t.mock.method(engine, 'query', async () => ({ data: [{ count: 'unknown' }], period, computedAt: new Date() }))
  await assert.rejects(analytics.getUsage('count', period), /Invalid metric/)
  await assert.rejects(analytics.getMetrics(['count'], period), /Invalid metric/)
})

test('a materialized view shares one refresh, isolates reads and invalidates on replacement', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  const { analytics, calls } = fixture()
  const view = countsView(50)
  const read = () => analytics.getMaterialized(view.name)
  await assert.rejects(read(), /not found/)
  analytics.registerMaterializedView(view)
  const [first, second] = await Promise.all([read(), read()])
  assert.equal(calls.length, 1)
  assert.equal(view.lastRefreshed?.getTime(), 1000)
  assert.deepEqual(first, second)
  assert.notEqual(first, second)
  t.mock.timers.tick(49)
  assert.deepEqual(await read(), first)
  t.mock.timers.tick(1)
  assert.notDeepEqual(await read(), first)
  assert.equal(calls.length, 2)
  await analytics.refreshMaterializedView(view.name)
  await read()
  assert.equal(calls.length, 3)
  analytics.registerMaterializedView(view)
  await read()
  assert.equal(calls.length, 4)
})

test('failed refreshes can be retried without marking the view fresh', async t => {
  const { analytics, engine } = fixture()
  const view = countsView()
  analytics.registerMaterializedView(view)
  t.mock.method(engine, 'query', async () => { throw Error('read failed') }, { times: 1 })
  await assert.rejects(analytics.getMaterialized(view.name), /read failed/)
  assert.equal(view.lastRefreshed, undefined)
  await analytics.getMaterialized(view.name)
  assert.ok(view.lastRefreshed)
})

test('the cache owns its result and rejects unusable results before marking a view fresh', async t => {
  const { analytics, engine } = fixture()
  const view = countsView()
  const row = { count: 1 }
  let invalid = true
  t.mock.method(engine, 'query', async () => ({
    data: [invalid ? { count: () => 1 } : row], period, computedAt: new Date(),
  }))
  analytics.registerMaterializedView(view)
  await assert.rejects(analytics.refreshMaterializedView(view.name), { name: 'DataCloneError' })
  assert.equal(view.lastRefreshed, undefined)
  invalid = false
  await analytics.refreshMaterializedView(view.name)
  row.count = 2
  assert.deepEqual((await analytics.getMaterialized(view.name)).data, [{ count: 1 }])
})

test('a late refresh cannot update a re-registered view', async () => {
  const { analytics, calls } = fixture()
  const view = countsView()
  analytics.registerMaterializedView(view)
  const first = analytics.getMaterialized(view.name)
  analytics.registerMaterializedView(view)
  await first
  assert.equal(view.lastRefreshed, undefined)
  await analytics.getMaterialized(view.name)
  assert.equal(calls.length, 2)
})

test('refreshing a shared view definition does not extend another instance’s cached result', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  const view = countsView(50)
  const first = fixture()
  const second = fixture()
  first.analytics.registerMaterializedView(view)
  second.analytics.registerMaterializedView(view)
  await first.analytics.getMaterialized(view.name)
  t.mock.timers.tick(40)
  await second.analytics.getMaterialized(view.name)
  t.mock.timers.tick(10)
  await first.analytics.getMaterialized(view.name)
  assert.equal(first.calls.length, 2)
})

test('reusing a query builder cannot change a previously built query', () => {
  const builder = analyticsQuery().metrics('count').period(period.start, period.end).filter('orgId', orgId)
  const first = builder.build()
  builder.metrics('other').filter('orgId', 'other').lastDays(1)
  assert.deepEqual(first.metrics, ['count'])
  assert.deepEqual(first.filters, { orgId })
  assert.deepEqual(first.period, period)
})
