import assert from 'node:assert/strict'
import test from 'node:test'
import { plan } from './plan.mjs'

test('observed export start quota overrides the ordinary API request budget', () => {
  const p = plan()
  assert.equal(p.reservedCallsSec, 0.8)
  assert.equal(p.startsPerMinute, 2)
  assert.equal(p.exclusive.startsPerMinute, 8)
  assert.equal(plan({ share: 1, headroom: 0 }).startBoundSec, 10/60)
  assert.equal(plan({ startsPerVerifiedExport: 2 }).stateCapacity, 1/60)
  assert.equal(plan({ startsPerVerifiedExport: 2 }).startBoundSec, 2/60)
})

test('shared API, concurrency and traffic budgets can constrain throughput independently', () => {
  assert.equal(plan({ accountStartsPerMinute: 6000, share: 1, headroom: 0, slots: 10 }).stateCapacity, 4)
  assert.equal(plan({ callsPerExport: 80 }).stateCapacity, 0.01)
  assert.equal(plan({ slots: 1, holdSec: 100 }).stateCapacity, 0.01)
  assert.equal(plan({ databaseZipBytes: 1e9 }).stateCapacity, 0.01)
  assert.throws(() => plan({ share: 2 }))
  assert.throws(() => plan({ unknown: 1 }))
})

test('minimum cycle includes even a single dirty owner and scales to 100k', () => {
  const { cases } = plan()
  assert.deepEqual(cases.map(r => r.fixed[0].minCycleSec), [300,3000,30000,300000,3000000])
  assert.equal(cases[0].fixed[2].minCycleSec,30)
  assert.equal(cases.at(-1).fixed[2].minCycleSec,30000)
  assert.equal(cases.at(-1).fixed[2].exclusiveMinCycleSec,7500)
})

test('dirty probability and hot/cold rates conserve the offered event rate', () => {
  for (const r of plan().cases) {
    const [h,c] = r.dirtyState.intervals
    assert(Math.abs(h.rate*h.count + c.rate*c.count - r.changesSec) < 1e-9)
    assert(Math.abs(h.dirty - (1-Math.exp(-h.rate*h.cadence))) < 1e-9)
    assert(r.rates[0].dirtyPercent60s < r.rates[1].dirtyPercent60s)
    assert(r.rates[1].dirtyPercent60s < r.rates[2].dirtyPercent60s)
    for (const m of [r.dirtyState,r.pollAll,r.dirtyWithLog]) {
      assert(m.load <= 1 && m.load > 0)
      if (m.requestedLoad > 1) assert(Math.abs(m.load - 1) < 1e-7)
      assert(Math.abs(m.amplification - m.transferredGB / r.logGB) < 1e-8)
    }
  }
})

test('retained history changes payload, nominal horizon and cost independently', () => {
  const {cases} = plan({ exportUSDPerMillion: 1 })
  const s = cases[2].dirtyState
  assert(Math.abs(s.exportUSD - 0.0864) < 1e-8)
  assert(Math.abs(s.transferredGB - 86.4) < 1e-8)
  assert(cases[2].dirtyWithLog.amplification > s.amplification)
  assert.equal(cases[2].dirtyWithLog.nominalLogWindowFits,true)
  assert.equal(cases.at(-1).dirtyWithLog.nominalLogWindowFits,false)
  assert.equal(cases.at(-1).dirtyState.nominalLogWindowFits,null)
})
