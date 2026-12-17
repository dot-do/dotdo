import assert from 'node:assert/strict'
import test from 'node:test'
import { createSaaSModel, postgresDoModel as postgres } from '../../models/src/index.ts'
import { BillingService, InvoiceGenerator, type OrgId, type Subscription, type SubscriptionId } from '../src/index.ts'

const orgId = 'shop' as OrgId
const period = { start: new Date('2026-01-01'), end: new Date('2026-02-01') }
const subscription: Subscription = {
  id: 'sub' as SubscriptionId,
  orgId,
  modelId: postgres.id,
  planId: 'pro',
  status: 'active',
  currentPeriodStart: period.start,
  currentPeriodEnd: period.end,
}
const meterService = {
  orgId,
  async getAllUsage() {
    return { queries: 1_002_500, storage_gb: 11, unpriced: 5 }
  },
}

test('the subscribed plan determines both the base price and per-metric overages in cents', async () => {
  assert.equal(postgres.tiers, postgres.pricing.tiers)
  const generator = new InvoiceGenerator({ orgId, meterService })
  const requested = structuredClone(period)
  const model = structuredClone(postgres)
  const draft = generator.generate(requested, model, subscription)
  requested.end.setTime(0)
  model.tiers[1].price = 0
  const invoice = await draft
  assert.deepEqual(invoice.period, period)
  assert.deepEqual(invoice.lineItems.map(item => [item.metric, item.quantity, item.unitPrice, item.amount]), [
    [undefined, 1, 2900, 2900],
    ['queries', 2500, 0.01, 25],
    ['storage_gb', 1, 10, 10],
  ])
  assert.equal(invoice.total, 2935)
  assert.equal(invoice.subscriptionId, subscription.id)
})

test('top-level tiers work too, and an unlimited metric incurs no overage even when a rate is set', async () => {
  const model = createSaaSModel({
    ...postgres,
    pricing: { model: 'hybrid' },
    tiers: [{ ...postgres.tiers[1], limits: { queries: -1 }, overageRates: { queries: 1, constructor: 1 } }],
  })
  const generator = new InvoiceGenerator({ orgId, meterService })
  assert.equal((await generator.generate(period, model, subscription)).total, 2900)
})

test('mismatched organization, meter, model and unknown plan fail before reading usage', async () => {
  const other = 'other' as OrgId
  assert.throws(() => new InvoiceGenerator({ orgId: other, meterService }), /organization/)
  const generator = new InvoiceGenerator({ orgId, meterService: {
    orgId, async getAllUsage() { assert.fail('unexpected usage read') },
  } })
  await assert.rejects(generator.generate(period, postgres, { ...subscription, orgId: other }), /organization/)
  await assert.rejects(generator.generate(period, postgres, { ...subscription, modelId: 'other' }), /model/)
  await assert.rejects(generator.generate(period, postgres, { ...subscription, planId: 'missing' }), /plan/)
})

test('the local service retains one subscription, drafts invoices and honors scheduled cancellation', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-31T12:00:00Z') })
  const service = new BillingService({ orgId, meterService })
  assert.equal(await service.getSubscription(), null)
  const input = { modelId: postgres.id, planId: 'pro' }
  const sub = await service.createSubscription(input)
  assert.equal(sub.currentPeriodEnd.toISOString(), '2026-02-28T12:00:00.000Z')
  sub.planId = 'free'
  await assert.rejects(service.createSubscription(input), /subscription/)
  const invoice = await service.generateInvoice({ start: sub.currentPeriodStart, end: sub.currentPeriodEnd }, postgres)
  assert.equal(invoice.total, 2935)
  assert.equal(invoice.status, 'draft')
  await assert.rejects(service.cancelSubscription('other' as SubscriptionId), /subscription/)
  assert.equal((await service.cancelSubscription(sub.id)).status, 'active')
  t.mock.timers.tick(sub.currentPeriodEnd.getTime() - Date.now())
  assert.equal((await service.getSubscription())?.status, 'canceled')
  const next = await service.createSubscription(input)
  assert.equal((await service.cancelSubscription(next.id, false)).status, 'canceled')
})

test('renewal preserves the UTC anniversary across short months and scheduled cancellation', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-31T12:34:56Z') })
  const service = new BillingService({ orgId, meterService })
  const sub = await service.createSubscription({ modelId: postgres.id, planId: 'pro' })
  t.mock.timers.tick(Date.parse('2026-03-02') - Date.now())
  const renewed = await service.getSubscription()
  assert.deepEqual(renewed?.currentPeriodStart, sub.currentPeriodEnd)
  assert.equal(renewed?.currentPeriodEnd.toISOString(), '2026-03-31T12:34:56.000Z')
  const scheduled = await service.cancelSubscription(sub.id)
  assert.equal(scheduled.status, 'active')
  assert.deepEqual(scheduled.canceledAt, scheduled.currentPeriodEnd)
  t.mock.timers.tick(scheduled.currentPeriodEnd.getTime() - Date.now())
  assert.deepEqual(await service.getSubscription(), { ...scheduled, status: 'canceled' })
})

test('the local service only drafts the current billing period, including after skipped months', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: period.start.getTime() })
  const service = new BillingService({ orgId, meterService })
  await service.createSubscription({ modelId: postgres.id, planId: 'pro' })
  const past = { start: new Date('2018-01-01'), end: new Date('2018-02-01') }
  await assert.rejects(service.generateInvoice(past, postgres), /period/)
  await assert.rejects(service.generateInvoice({ ...period, end: new Date('2026-01-31') }, postgres), /period/)
  t.mock.timers.tick(Date.parse('2027-03-01') - Date.now())
  await assert.rejects(service.generateInvoice(period, postgres), /period/)
  const current = { start: new Date('2027-03-01'), end: new Date('2027-04-01') }
  assert.deepEqual((await service.generateInvoice(current, postgres)).period, current)
})

test('a local trial becomes billable on expiry without a second subscription', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: period.start.getTime() })
  const service = new BillingService({ orgId, meterService: {
    orgId,
    async getAllUsage(window) {
      assert.equal(window.start.toISOString(), '2026-01-02T00:00:00.000Z')
      assert.deepEqual(window.end, period.end)
      return {}
    },
  } })
  const sub = await service.createSubscription({ modelId: postgres.id, planId: 'free', trialDays: 1 })
  assert.equal(sub.status, 'trialing')
  await assert.rejects(service.generateInvoice(period, postgres), /active subscription/)
  t.mock.timers.tick(86_400_000)
  assert.equal((await service.getSubscription())?.status, 'active')
  const invoice = await service.generateInvoice(period, postgres)
  assert.equal(invoice.subscriptionId, sub.id)
  assert.equal(invoice.total, 0)
})

test('local billing rejects unsupported payment options instead of silently accepting them', async () => {
  assert.throws(() => new BillingService({ orgId, stripeApiKey: 'unsupported' }), /Stripe/)
  const service = new BillingService({ orgId })
  await assert.rejects(service.createSubscription({ planId: 'pro', paymentMethodId: 'unsupported' }), /payment/i)
  assert.equal(await service.getSubscription(), null)
})

test('a monthly subscription cannot bill an annual tier on every renewal', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: period.start.getTime() })
  const service = new BillingService({ orgId, meterService })
  await service.createSubscription({ modelId: postgres.id, planId: 'pro' })
  const annual = structuredClone(postgres)
  annual.tiers[1].interval = 'year'
  await assert.rejects(service.generateInvoice(period, annual), /monthly/)
})
