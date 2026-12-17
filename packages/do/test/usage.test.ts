import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { DO, EventEmitter, type Event, type OrgId, type EventId } from '../src/index.ts'
import { createBillingMiddleware, EntitlementService, MeterService } from '../../billing/src/index.ts'

const orgId = 'shop' as OrgId
const period = { start: new Date('2026-01-01'), end: new Date('2026-02-01') }

function storage() {
  const db = new DatabaseSync(':memory:')
  const sql = { exec(query: string, ...args: SQLInputValue[]) { return db.prepare(query).all(...args) } }
  const state = (id: string) => ({ id, storage: { sql } }) as unknown as DurableObjectState
  return { state, sql: sql as unknown as SqlStorage }
}

class Shop extends DO {
  record(metric: string, value: number) { return this.recordUsage(metric, value) }
  usage(metric: string) { return this.getUsage(metric, period) }
  query(body: unknown) {
    return this.fetch(new Request('https://example.org/analytics', { method: 'POST', body: JSON.stringify(body) }))
  }
}

test('DOs record local usage without a pipeline, group by UTC and parse HTTP periods', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: period.start.getTime() })
  const { state } = storage()
  const shop = new Shop(state('a'), { ORG_ID: orgId })
  const other = new Shop(state('b'), { ORG_ID: orgId })
  const metric = "calls' & refunds"
  assert.equal(await shop.usage(metric), 0)
  await shop.record(metric, 4)
  await other.record(metric, 33)
  t.mock.timers.tick(86400000)
  await shop.record(metric, 3)
  assert.equal(await shop.usage(metric), 7)
  const result = await shop.query({ period, metrics: [metric, 'bytes'], groupBy: 'day' })
  assert.equal(result.status, 200)
  assert.deepEqual((await result.json() as { data: unknown[] }).data, [
    { bucket: '2026-01-02', [metric]: 3, bytes: 0 },
    { bucket: '2026-01-01', [metric]: 4, bytes: 0 },
  ])
  assert.equal((await shop.query({ metrics: ['calls'] })).status, 400)
  assert.equal((await shop.query({ metrics: ['calls'], period: { start: 'invalid', end: '2026-01-01' } })).status, 400)
})

test('pipeline delivery and local metering share one event identity', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: period.start.getTime() })
  const { state, sql } = storage()
  const records: Record<string, unknown>[] = []
  const shop = new Shop(state('a'), { ORG_ID: orgId, EVENTS_PIPELINE: {
    async send(events) { records.push(...events) },
  } })
  await shop.record('calls', 4)
  await shop.alarm()
  const event = records.find(row => row.type === 'usage.recorded')!
  assert.equal(event.timestamp, period.start.toISOString())
  const meter = new MeterService({ orgId, sql })
  const delivered = event as Parameters<MeterService['record']>[0]
  await meter.record(delivered)
  await assert.rejects(meter.record({ ...delivered, timestamp: 'yesterday' }), /timestamp/)
  assert.equal(await meter.getUsage('calls', period), 4)
  assert.equal(await shop.usage('calls'), 4)
})

test('meters isolate organizations, handle duplicate deliveries and honor exclusive period ends', async () => {
  const { sql } = storage()
  const a = new MeterService({ orgId, sql })
  const b = new MeterService({ orgId: 'second' as OrgId, sql })
  const event = { id: 'one' as EventId, type: 'usage.recorded', timestamp: period.start, data: { metric: '__proto__', value: 2 } }
  await a.record(event)
  await a.record(event)
  await a.record({ ...event, timestamp: period.end, id: 'late' as EventId })
  await b.record({ ...event, data: { metric: 'calls', value: 19 } })
  assert.deepEqual(await a.getAllUsage(period), { ['__proto__']: 2 })
  assert.equal(await a.getUsage('constructor', period), 0)
  assert.equal(await b.getUsage('calls', period), 19)
  await assert.rejects(b.record({ ...event, orgId }), /scope/)
  await assert.rejects(a.record({ ...event, data: { ...event.data, value: 3 } }), /Conflicting/)
  await assert.rejects(a.record({ ...event, data: { ...event.data, value: NaN } }), /Invalid/)
})

test('invalid filters, conflicting scopes and reserved group columns return client errors', async () => {
  const shop = new Shop(storage().state('a'), { ORG_ID: orgId })
  for (const options of [{ filters: { orgId: 'other' } }, { filters: { unknown: true } }, { groupBy: 'day' }]) {
    assert.equal((await shop.query({ period, metrics: ['bucket'], ...options })).status, 400)
  }
})

test('old meter tables are never silently assigned to a new organization', async () => {
  for (const populated of [false, true]) {
    const { sql } = storage()
    sql.exec('CREATE TABLE usage_events(id TEXT PRIMARY KEY, metric TEXT, value REAL, timestamp TEXT, event_id TEXT, metadata TEXT)')
    if (populated) sql.exec("INSERT INTO usage_events(id, value) VALUES ('old', 42)")
    const meter = new MeterService({ orgId, sql })
    if (populated) {
      await assert.rejects(meter.init(), /Unscoped usage_events/)
      assert.equal([...sql.exec('SELECT value FROM usage_events')][0].value, 42)
    } else {
      await meter.init()
      assert.deepEqual(await meter.getAllUsage(period), {})
    }
  }
})

test('limits and recording always use the same meter', () => {
  const { sql } = storage()
  const meterService = new MeterService({ orgId, sql })
  const entitlementService = new EntitlementService({ orgId, meterService })
  const wrong = new MeterService({ orgId: 'another' as OrgId, sql })
  assert.throws(() => createBillingMiddleware({ entitlementService, meterService: wrong }), /same meter/)
  assert.ok(createBillingMiddleware({ entitlementService }).meter('calls'))
})

test('a failed automatic flush keeps the accepted event ID and original value for retry', async () => {
  const records: Record<string, unknown>[] = []
  const accepted: Event[] = []
  let attempts = 0
  const emitter = new EventEmitter({
    batchSize: 1, onEvent: event => { accepted.push(event) },
    pipeline: { async send(batch) {
      if (++attempts <= 2) throw Error('delivery failed')
      records.push(...batch)
    } },
  })
  const data = { metric: 'calls', value: 1 }
  const id = await emitter.emit({ type: 'usage.recorded', data })
  data.value = 111
  assert.equal(emitter.pendingCount, 1)
  await assert.rejects(emitter.flush(), /delivery failed/)
  await emitter.flush()
  assert.equal(emitter.pendingCount, 0)
  assert.deepEqual(accepted.map(e => e.id), [id])
  assert.deepEqual(records.map(e => [e.id, e.data]), [[id, { metric: 'calls', value: 1 }]])
})

test('configured emitters reject cross-organization events before either delivery path', async () => {
  const emitter = new EventEmitter({
    orgId, onEvent() { assert.fail('unexpected local write') },
    pipeline: { async send() { assert.fail('unexpected pipeline delivery') } },
  })
  await assert.rejects(emitter.emit({ orgId: 'other' as OrgId, type: 'signup', data: {} }), /organization/)
  assert.equal(emitter.pendingCount, 0)
})

test('inherited names do not grant an overage allowance', async () => {
  const meterService = new MeterService({ orgId, sql: storage().sql })
  const entitlement = new EntitlementService({ orgId, meterService })
  entitlement.setPlan({ id: 'basic', name: 'Basic', interval: 'month', price: 0, features: [], limits: { constructor: 0 }, overageRates: {} })
  assert.equal((await entitlement.checkLimit('constructor')).allowed, false)
})

test('a rejected local write never queues a pipeline event', async () => {
  const emitter = new EventEmitter({
    async onEvent() { throw Error('write rejected') },
    pipeline: { async send() { assert.fail('uncommitted event') } },
  })
  await assert.rejects(emitter.emit({ type: 'signup', data: {} }), /write rejected/)
  assert.equal(emitter.pendingCount, 0)
})
