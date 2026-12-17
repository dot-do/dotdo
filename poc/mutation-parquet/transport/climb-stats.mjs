import assert from 'node:assert/strict'
import { configs, totalRows } from './climb-worker.mjs'

export function summary(runs) {
  const { width, lanes } = runs[0]
  const batches = runs.flatMap(r => r.batches)
  const ms = batches.map(b => b.ms).sort((a,b) => a-b)
  const rows = runs.reduce((n,r) => n + r.accepted, 0)
  const elapsed = runs.reduce((n,r) => n + r.elapsedMs, 0)
  const rate = rows * 1000 / elapsed
  const averageActive = ms.reduce((s,n) => s+n, 0) / elapsed
  return { width, lanes, rows, calls: ms.length, rates: runs.map(r => r.rowsPerSec),
    pooledPerSec: Math.round(rate), MBPerSec: +(rate * 700 / 1e6).toFixed(2),
    p50: ms[Math.ceil(ms.length * 0.5)-1], p95: ms[Math.ceil(ms.length * 0.95)-1], max: ms.at(-1),
    averageActive: +averageActive.toFixed(2) }
}

export function checkPhase(phase, jobs) {
  assert.equal(phase.runs.length, jobs.length)
  for (const [i,r] of phase.runs.entries()) {
    assert.deepEqual([r.width, r.lanes, r.rows], jobs[i])
    assert.equal(r.failed, 0)
    assert.equal(r.accepted, r.rows)
    assert.equal(r.peak, r.lanes)
    assert.equal(r.batches.length, r.rows / r.width)
    assert(r.batches.every(b => b.ok && b.ms >= 0 && b.startMs + b.ms <= r.elapsedMs))
    assert.equal(new Set(r.batches.map(b => b.batch)).size, r.batches.length)
    assert.equal(r.rowsPerSec, Math.round(r.rows * 1000 / r.elapsedMs))
  }
}

export function choose({ forward, reverse }) {
  const sweep = configs.map((_,i) => summary([forward.runs[i], reverse.runs.at(-1-i)]))
  const best = Math.max(...sweep.map(s => s.pooledPerSec))
  return { sweep, winner: sweep.findIndex(s => s.pooledPerSec === best) }
}

export function finalize(receipt) {
  const { warmup, forward, reverse, confirm } = receipt
  const all = [warmup, forward, reverse, confirm].flatMap(p => p.runs)
  const calls = all.reduce((n,r) => n + r.batches.length, 0)
  const accepted = all.reduce((n,r) => n + r.accepted, 0)
  assert.equal(accepted, totalRows)
  return { calls, accepted, arrayBytes: 701 * accepted + calls, ...choose(receipt),
    validation: summary(confirm.runs) }
}
