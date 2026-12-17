// Offline audit of the December campaign. No account or network required.
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import test from 'node:test'

const read = file => JSON.parse(readFileSync(new URL(file + '.json', import.meta.url)))
const k2 = id => read('k2-' + id)
const bindings = [1797513962718, 1797514064184, 1797514679003].map(k2)
const delivery = [1797514437512, 1797514637612].map(k2)
const pipelines = ['pipeline-binding', 'pipeline-binding-bulk'].map(read)

test('matched producer comparisons have identical batch counts, sizes and concurrency', () => {
  // Preserve the completed routes before the 404, use the isolated rerun for the missing route.
  assert.equal(bindings[0].failed, 'Worker invocation HTTP 404')
  assert(bindings[1].ok && bindings[1].shardedOnly && bindings[2].ok)
  for (const p of pipelines) {
    const matched = bindings.filter(b => b.width === p.width)
    const runs = matched.flatMap(b => b.runs[0].sends)
    assert.equal(p.rowBytes, 700)
    assert(matched.every(b => b.rowBytes === p.rowBytes && b.rows === p.perTrial && b.binding))
    for (const group of [p.trials, runs]) {
      assert.deepEqual(group.map(t => [t.streams, t.lanes]), [[1, 1], [1, 4], [4, 4]])
      for (const t of group) {
        assert.equal(t.accepted, 5000)
        assert.equal(t.requestMs?.length ?? t.sendMs.samples, 5000 / p.width)
        assert.equal(t.rowsPerSecThroughResponse ?? t.acceptedPerSec, Math.round(5000000 / t.elapsedMs))
      }
    }
  }
})

test('each K2 readback consumed and acknowledged every row and checked each empty tail', () => {
  assert.deepEqual(delivery.map(r => r.width), [100, 500])
  for (const r of delivery) {
    assert(r.ok && !r.binding)
    assert.deepEqual(r.runs.map(t => t.streams), [1, 4])
    for (const op of ['subscribe', 'unsubscribe', 'tail']) assert.equal(r.http[op + ' 200'], 5)
    assert.equal(r.http['ack 200'], 10000 / r.width)
    for (const t of r.runs) {
      assert.deepEqual([t.accepted, t.verified, t.acked], [5000, 5000, 5000])
      assert.equal(t.latencyMs.sentToRead.samples, 5000)
      assert.equal(t.ackedPerSec, Math.round(5000000 / t.ackMs))
    }
  }
})

test('all transport receipts record cleanup including permission probes and the partial run', () => {
  const reports = [k2(1797513742345), k2(1797513783575), ...bindings, ...delivery]
  let streams = 0
  for (const r of reports) for (const { cleanup: c } of r.runs) {
    assert(c.absent && c.created === c.deleted && !c.subscriptionError)
    streams += c.deleted
  }
  assert.equal(streams, 24)
  assert(read('pipeline-ingress').cleanup.streamAbsent)
  for (const p of pipelines) assert.equal(p.cleanup.streamsAbsent, 4)
  for (const c of [...pipelines.map(p => p.cleanup), ...bindings.map(b => b.runs[0].cleanup)]) {
    assert(c.workerAbsent)
    assert.equal(c.unauthorizedStatus, 403)
  }
})
