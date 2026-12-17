import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { setTimeout as pause } from 'node:timers/promises'
import worker, { configs, plan, totalRows } from './climb-worker.mjs'
import { checkPhase, choose, finalize } from './climb-stats.mjs'

test('every candidate uses whole waves and stays under both budgets', () => {
  assert.equal(totalRows, 272000)
  assert(totalRows * 702 < 200e6)
  for (let i = 0; i < configs.length; i++) {
    let n = 0
    for (const path of ['/warmup','/forward','/reverse','/confirm/' + i]) {
      const { offset, jobs } = plan(path)
      assert.equal(offset, n)
      for (const [size, lanes, rows] of jobs) {
        assert.equal(rows % (size * lanes), 0)
        assert(size * 701 + 1 < 5e6 && lanes <= 6)
        n += rows
      }
    }
    assert.equal(n, totalRows)
  }
  assert.equal(plan('/confirm/100'), undefined)
})

test('bounded concurrency, unique identities, exactly 700 bytes and complete delivery to a mock', async () => {
  const seen = new Set(), record = {}
  let inFlight = 0, peak = 0
  const env = { STREAM: { async send(rows) {
    peak = Math.max(peak, ++inFlight)
    for (const row of rows) {
      assert.equal(Buffer.byteLength(JSON.stringify(row)), 700)
      assert(!seen.has(row.id))
      seen.add(row.id)
    }
    await pause(1)
    inFlight--
  } } }
  for (const label of ['warmup','forward','reverse','confirm']) {
    const path = '/' + label + (label === 'confirm' ? '/' + choose(record).winner : '')
    record[label] = await (await worker.fetch(new Request('https://local' + path), env)).json()
    checkPhase(record[label], plan(path).jobs)
  }
  assert.equal(peak, 6)
  assert.equal(seen.size, totalRows)
  assert.equal(finalize(record).accepted, totalRows)
})

test('first rejection drains already-active sends and stops dispatch without retry', async () => {
  let calls = 0
  const env = { STREAM: { async send() { if (++calls === 1) throw Error('mock throttle'); await pause(2) } } }
  const phase = await (await worker.fetch(new Request('https://local/forward'), env)).json()
  assert.equal(calls, 4)
  assert.equal(phase.runs.length, 1)
  assert.equal(phase.runs[0].failed, 1)
  assert.equal(phase.runs[0].accepted, 1500)
  assert.throws(() => checkPhase(phase, plan('/forward').jobs))
})

test('recompute recorded results, verify cleanup and winner selection', async () => {
  const files = (await readdir(import.meta.dirname)).filter(f => /^climb-\d+\.json$/.test(f))
  for (const f of files) {
    const rec = JSON.parse(await readFile(new URL(f, import.meta.url)))
    assert(rec.cleanup.workerAbsent && rec.cleanup.streamAbsent)
    if (rec.failure) continue
    assert.equal(rec.cleanup.unauthorizedStatus, 403)
    for (const name of ['warmup','forward','reverse','confirm']) {
      const path = '/' + name + (name === 'confirm' ? '/' + choose(rec).winner : '')
      checkPhase(rec[name], plan(path).jobs)
    }
    assert.deepEqual(rec.summary, finalize(rec))
  }
})
