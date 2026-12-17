import assert from 'node:assert/strict'
import { test } from 'node:test'
import { score, type Arm } from './score.ts'

// Unit-test arithmetic only. No benchmark observations or external resources.
function arm(variant: string, factor: number): Arm {
  const sample = {
    startedAt: '2026-12-17T00:00:00Z', seconds: 3600, offered: 36_000, verified: 36_000,
    exact: true, backlogStable: true, oldestPendingMs: 3000, p99Ms: 1000,
  }
  return {
    campaignId: 'synthetic', variant, workloadHash: 'a'.repeat(64), pricesHash: 'b'.repeat(64),
    recoveryHours: 24, p99BudgetMs: 2000, pendingBudgetMs: 5000,
    capacity: { ...sample, runId: variant + '-capacity', higherRateFailed: true,
      offered: 360_000 * factor, verified: 360_000 * factor },
    matched: { ...sample, runId: variant + '-load', costBoundary: 'all-in-marginal-v1',
      usd: 36 / factor, p99Ms: 1000 / factor },
  }
}

test('capacity throughput and matched-load spend and latency have separate denominators', () => {
  const result = score({ control: arm('a', 1), candidate: arm('b', 10) })
  assert.deepEqual(result.candidate, { perSec: 1000, usdPerMillion: 100, p99Ms: 100 })
  assert.deepEqual(result.ratios, { throughput: 10, savings: 10, latency: 10 })
  assert.equal(result.simultaneous, 10)
  assert.equal(result.meets10x, true)
  assert.equal(result.outcome, 'candidate-dominates')
})

test('an exact tenfold improvement survives fractional rates and unit costs', () => {
  const control = arm('a', 1)
  const candidate = arm('b', 10)
  control.capacity.offered = control.capacity.verified = 36_010
  candidate.capacity.offered = candidate.capacity.verified = 360_100
  for (const { matched } of [control, candidate]) matched.offered = matched.verified = 36_005
  const result = score({ control, candidate })
  assert.deepEqual(result.ratios, { throughput: 10, savings: 10, latency: 10 })
  assert.equal(result.meets10x, true)
})

test('one regression or a smaller gain rules out a simultaneous win', () => {
  const control = arm('a', 1), candidate = arm('b', 10)
  candidate.matched.usd = 72
  const result = score({ control, candidate })
  assert.equal(result.outcome, 'tradeoff')
  assert.equal(result.simultaneous, 0.5)
  assert.equal(result.meets10x, false)
  candidate.matched.usd = 36
  assert.equal(score({ control, candidate }).outcome, 'candidate-dominates')
  assert.equal(score({ control, candidate }).meets10x, false)
  assert.equal(score({ control: candidate, candidate: control }).outcome, 'control-dominates')
  assert.equal(score({ control, candidate: arm('b', 1) }).outcome, 'equal')
})

test('unpaired, unverified, unsustainable and partial measurements fail closed on either arm', () => {
  for (const change of [
    { campaignId: 'stale' }, { workloadHash: 'c'.repeat(64) }, { pricesHash: 'd'.repeat(64) },
    { recoveryHours: 4 }, { p99BudgetMs: 3000 }, { pendingBudgetMs: 6000 },
  ]) assert.throws(() => score({ control: arm('a', 1), candidate: { ...arm('b', 10), ...change } }))
  for (const side of ['control', 'candidate'] as const) {
    for (const [stage, change] of [
      ['matched', { startedAt: '2026-12-18T00:00:01Z' }], ['capacity', { seconds: 60 }],
      ['matched', { offered: 1000, verified: 1000 }], ['capacity', { verified: 0 }],
      ['matched', { exact: false }], ['capacity', { backlogStable: false }],
      ['capacity', { oldestPendingMs: 5001 }], ['matched', { p99Ms: 2001 }],
      ['capacity', { higherRateFailed: false }], ['matched', { costBoundary: 'projector-only' }],
      ['matched', { usd: NaN }], ['matched', { usd: 0 }], ['capacity', { runId: 'a-load' }],
    ] as const) {
      const pair = { control: arm('a', 1), candidate: arm('b', 10) }
      Object.assign(pair[side][stage], change)
      assert.throws(() => score(pair))
    }
  }
})
