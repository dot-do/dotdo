import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

type Point = {
  runId: string
  startedAt: string
  seconds: number
  offered: number
  verified: number
  exact: boolean
  backlogStable: boolean
  oldestPendingMs: number
  p99Ms: number
}

export type Arm = {
  campaignId: string
  variant: string
  workloadHash: string
  pricesHash: string
  recoveryHours: number
  p99BudgetMs: number
  pendingBudgetMs: number
  capacity: Point & { higherRateFailed: boolean }
  matched: Point & { costBoundary: 'all-in-marginal-v1', usd: number }
}

function positive(value: number, name: string) {
  assert(Number.isFinite(value) && value > 0, 'Invalid ' + name)
  return value
}

export function score({ control, candidate }: { control: Arm, candidate: Arm }) {
  const runs = new Set<string>()
  const starts: number[] = []
  function measure(arm: Arm) {
    for (const id of [arm.campaignId, arm.variant]) assert(typeof id === 'string' && id.trim(), 'Missing ID')
    for (const hash of [arm.workloadHash, arm.pricesHash]) {
      assert(typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash), 'Expected SHA-256')
    }
    for (const field of ['recoveryHours', 'p99BudgetMs', 'pendingBudgetMs'] as const) positive(arm[field], field)
    const { capacity, matched } = arm
    for (const p of [capacity, matched]) {
      assert(typeof p.runId === 'string' && p.runId.trim() && !runs.has(p.runId), 'Missing or reused run')
      runs.add(p.runId)
      const start = Date.parse(p.startedAt)
      assert(Number.isFinite(start) && p.startedAt.endsWith('Z'), 'Expected UTC timestamp')
      starts.push(start)
      assert(Number.isSafeInteger(p.seconds) && p.seconds >= 3600, 'Requires an hour of sustained load')
      assert(Number.isSafeInteger(p.offered) && p.offered > 0 && p.verified === p.offered, 'Incomplete delivery')
      assert(p.exact === true, 'Correctness gate failed')
      assert(p.backlogStable === true, 'Growing backlog')
      assert(Number.isFinite(p.oldestPendingMs) && p.oldestPendingMs >= 0 &&
        p.oldestPendingMs <= arm.pendingBudgetMs, 'Pending age budget exceeded')
      assert(positive(p.p99Ms, 'p99Ms') <= arm.p99BudgetMs, 'Latency budget exceeded')
    }
    assert(capacity.higherRateFailed === true, 'Capacity was not bracketed')
    assert(matched.costBoundary === 'all-in-marginal-v1', 'Incomplete cost boundary')
    const perSec = capacity.verified / capacity.seconds
    assert(perSec >= matched.offered / matched.seconds, 'Matched load above measured capacity')
    const usdPerMillion = positive(matched.usd, 'matched spend') * 1e6 / matched.verified
    return { perSec, usdPerMillion: positive(usdPerMillion, 'cost'), p99Ms: matched.p99Ms }
  }

  const a = measure(control)
  const b = measure(candidate)
  assert.notEqual(control.variant, candidate.variant, 'Same variant')
  for (const field of ['campaignId', 'workloadHash', 'pricesHash', 'recoveryHours', 'p99BudgetMs', 'pendingBudgetMs'] as const) {
    assert.equal(control[field], candidate[field], 'Unmatched ' + field)
  }
  assert(Math.max(...starts) - Math.min(...starts) <= 24 * 3600_000, 'Rerun the control in the same day-long campaign')
  assert.equal(control.capacity.seconds, candidate.capacity.seconds, 'Unmatched capacity duration')
  assert.equal(control.matched.seconds, candidate.matched.seconds, 'Unmatched load duration')
  assert.equal(control.matched.offered, candidate.matched.offered, 'Unmatched offered load')
  // Cancel the common durations and verified counts before rounding unit rates.
  const ratios = {
    throughput: candidate.capacity.verified / control.capacity.verified,
    savings: control.matched.usd / candidate.matched.usd,
    latency: a.p99Ms / b.p99Ms,
  }
  const factors = Object.values(ratios)
  for (const factor of factors) positive(factor, 'ratio')
  const simultaneous = Math.min(...factors)
  const best = Math.max(...factors)
  const outcome = simultaneous === 1 && best === 1 ? 'equal'
    : simultaneous >= 1 ? 'candidate-dominates'
    : best <= 1 ? 'control-dominates'
    : 'tradeoff'
  return { control: a, candidate: b, ratios, simultaneous, meets10x: simultaneous >= 10, outcome }
}

if (import.meta.main) {
  assert(process.argv.length === 3, 'Usage: node handoff/score.ts pair.json')
  console.log(JSON.stringify(score(JSON.parse(readFileSync(process.argv[2], 'utf8'))), null, 2))
}
