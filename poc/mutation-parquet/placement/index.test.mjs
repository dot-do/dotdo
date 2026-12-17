import test from 'node:test'
import assert from 'node:assert/strict'
import { activeGBSeconds, bill, recommend } from './index.mjs'
import { demo, fixture } from './demo.mjs'

test('one object pays for the union of overlapping billable intervals', () => {
  assert.equal(activeGBSeconds([[2, 9], [3, 5], [0, 4], [11, 12]]), .128 * 10)
  assert.throws(() => activeGBSeconds([[1, 0]]))
  const x = fixture()
  x.managed.doGBSeconds++
  assert.equal(recommend(x).recommendation, 'blocked')
})

test('monthly account blocks and unit rates diverge', () => {
  const { other } = fixture()
  assert.equal(bill(other).total, 5)
  assert.equal(bill({ ...other, sqlWrites: 50000001 }).total, 6)
  assert.equal(bill({ ...other, doGBSeconds: 400001 }).total, 17.5)
  assert.equal(bill({ ...other, r2Writes: 1000001 }).total, 9.5)
  assert.equal(bill({ ...other, workerCpuMs: 30500000 }).total, 5.01)
  assert.equal(bill({ ...other, r2GB: 11 }, 'paid', .0185).r2GB, .0185)
  assert.equal(bill(fixture().managed, 'unit').doGBSeconds, 4.1472)
  assert.equal(demo().tinyFleet10000.fleetAlone.total, 13.526)
})

test('one billing cliff alone cannot buy a move, even to spare capacity', () => {
  const x = fixture('wall')
  Object.assign(x.host, { free: x.host.safe, opsUSD: 0, readOps: 0, writeOps: 0, networkGB: 0 })
  Object.assign(x.self, { r2Writes: 0, r2Reads: 0 })
  x.moveUSD = x.returnUSD = 0
  const d = recommend(x)
  assert.ok(d.comparison.paidSaving > 10 && d.comparison.unitSaving < 5)
  assert.equal(d.reason, 'savings')
})

test('block incomplete telemetry, unknown gates, unsafe capacity', () => {
  for (const mutate of [
    x => delete x.self.workerCpuMs, x => x.managed.sqlWrites = null, x => x.other.sqlGB = NaN,
    x => x.host.peak.writesPerSec = 6000, x => x.host.canAdd = false,
    x => x.complete = false, x => delete x.eligible.privacy, x => x.eligible.slo = false,
    x => delete x.host.usdPerMWrites, x => delete x.returnUSD, x => delete x.lastMove,
  ]) {
    const x = fixture()
    mutate(x)
    const d = recommend(x)
    assert.equal(d.recommendation, 'blocked')
    assert.equal(d.state.streak, 0)
  }
})

test('charge only avoidable capacity and reserve a return', () => {
  const x = fixture()
  const before = recommend(x).comparison.self.paid
  x.host.free = x.host.safe
  x.host.canAdd = false
  assert.equal(before - recommend(x).comparison.self.paid, x.host.nodeUSD)
  x.returnUSD = 1e4
  assert.equal(recommend(x).reason, 'savings')
})

test('missing, replayed, skipped and unconfirmed windows never advance a streak', () => {
  const x = fixture()
  const previous = recommend(x).state
  assert.equal(recommend({ ...x, previous }).recommendation, 'blocked')
  assert.equal(recommend({ ...x, previous, epoch: 3 }).state.streak, 1)
  assert.equal(recommend({ ...x, previous, epoch: 2, complete: false }).state.streak, 0)
  assert.equal(recommend({ ...x, previous, epoch: 2, current: 'self' }).recommendation, 'blocked')
})

test('review each direction after three consecutive wins, never change placement', () => {
  const { trace } = demo()
  assert.deepEqual(trace.filter(d => d.recommendation !== 'hold').map(d => [d.epoch, d.current, d.recommendation]),
    [[3, 'managed', 'review-self'], [10, 'self', 'review-managed']])
  assert.ok(trace.slice(3, 7).every(d => d.reason === 'cooldown' && d.streak === 0))
  assert.equal(trace.at(-1).current, 'managed')
})
