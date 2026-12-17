// Offline extraction from the two independent, earlier hosted tests. No secrets.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { digest } from '../shared.mjs'

const projects = new URL('../../../../', import.meta.url)
const rolls = await readFile(process.argv[2] ??
  new URL('data-worktrees/poc-ch-feed/packages/poc-ch-feed/results/rolls.jsonl', projects), 'utf8')
const readback = await readFile(process.argv[3] ??
  new URL('datasets.do/migration/live-pipeline/receipt.json', projects), 'utf8')
const raw = rolls.trim().split('\n').map(line => JSON.parse(line))
const measurements = []
for (const [run, q, rollSec, durationSec, expectedPerSec] of [
  ['r10', 'r10q1', 10, 180, 210], ['r30', 'r30q1', 30, 180, 210],
  ['r60', 'r60q1', 60, 240, 210], ['two', 'twoq1', 10, 240, 10], ['two', 'twoq2', 60, 240, 200],
]) {
  const matches = raw.filter(r => r.run === run && r.q === q)
  assert.equal(matches.length, 1)
  const { n, files, to_file_s, to_ch_s, total_s } = matches[0]
  assert.equal(n, durationSec * expectedPerSec)
  measurements.push({ run, q, rollSec, durationSec, n, files, observedRowsPerOfferedSecond: n / durationSec,
    toR2SecondsP50P99: to_file_s, fileToClickHouseSecondsP50P99: to_ch_s, endToEndSecondsP50P99: total_s })
}
const { startedAt, verifiedAt, verified, files } = JSON.parse(readback)
assert(verified === 2 && files.length === 1)
console.log(JSON.stringify({
  semanticsJson: { date: '2026-12-16', rollsSha256: await digest(rolls), measurements },
  separateIcebergReadback: { startedAt, verifiedAt, verified, files: files.length,
    elapsedMsIncludingVerification: Date.parse(verifiedAt) - Date.parse(startedAt) },
}, null, 2))
