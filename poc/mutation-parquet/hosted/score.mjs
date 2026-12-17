import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { trials, followup } from './trials.mjs'

const inputs = process.argv.length > 2 ? process.argv.slice(2) :
  ['tune-1797513939500.json', 'inline-1797514145419.json']
const samples = new Map()
const middle = numbers => [...numbers].sort((a, b) => a - b)[Math.floor(numbers.length / 2)]
for (const file of inputs) {
  const report = JSON.parse(readFileSync(new URL(file, import.meta.url)))
  const plan = report.mode === 'tune' ? trials : followup
  assert.equal(report.unauthenticatedStatus, 403)
  assert.deepEqual(report.cleanup, { deletedObjects: plan.length * 14, workerAbsent: true, bucketAbsent: true, classesAbsent: true })
  assert.deepEqual(report.runs.map(r => r.id), plan.map(p => p.id))
  for (const [i, r] of report.runs.entries()) {
    const { id, sources, width, callers } = plan[i]
    const expected = sources * width
    assert.equal(r.count, expected)
    assert.equal(r.clientGroups.length, callers)
    assert.equal(r.clientGroups.reduce((n, group) => n + group.accepted, 0), expected)
    assert.equal(r.intakeWrites, 2 * sources + 4)
    assert.equal(r.commit.checkpointWrites, 4)
    assert.equal(r.commit.sourcePuts + r.commit.index.puts, 14)
    assert.equal(r.commit.sourceGets, 4)
    for (const k of ['rows', 'edges', 'inverse']) assert.equal(r.verification[k], expected)
    assert.ok(r.wallMs >= r.intakeMs && r.wallMs >= r.commit.publishMs + r.commit.indexMs)
    const code = id[0]
    if (!samples.has(code)) samples.set(code, [])
    samples.get(code).push(r)
  }
}
const scores = []
for (const [code, rows] of samples) {
  const median = fn => Math.round(middle(rows.map(fn)))
  const { sources, width, callers, count } = rows[0]
  const rates = rows.map(r => Math.round(r.count * 1000 / r.wallMs))
  const writes = median(r => r.intakeWrites + r.commit.checkpointWrites)
  const gets = median(r => r.commit.sourceGets + r.commit.index.gets)
  // Prorated marginal meters only. Excludes worker CPU, source SQL, DO
  // duration, verification requests, retries, old snapshots and retirement.
  const partial = (writes + gets * 0.36 + 14 * 4.50) / count
  scores.push({ code, observations: rows.length, colos: [...new Set(rows.map(r => r.commit.colo))],
    sources, width, callers, count, throughIndexPerSec: middle(rates), range: [Math.min(...rates), Math.max(...rates)],
    clientIntakeMs: median(r => r.intakeMs), intakePerSec: median(r => count * 1000 / r.intakeMs),
    publishMs: median(r => r.commit.publishMs), reverseMs: median(r => r.commit.indexMs), wallMs: median(r => r.wallMs),
    projectorWrites: writes, gets, puts: 14, inlineBytesPerHop: median(r => r.commit.index.inlineBytes ?? 0),
    hotLookupMs: median(r => r.verification.lookupMs), hotLookupRanges: median(r => r.verification.ranges),
    partialUSDPerMillion: +partial.toFixed(6) })
}
console.log(JSON.stringify({ inputs, measurement: 'Median, client invocation through reverse commit. Correctness and cleanup required.',
  partial: 'Projection SQL writes + R2 read and write operations only, marginal USD per million mutations.',
  scores }, null, 2))
