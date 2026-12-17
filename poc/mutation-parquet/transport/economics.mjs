import assert from 'node:assert/strict'

// Decimal uncompressed bytes. Steady 30-day volume, paid account with
// all included Pipeline usage available. R2, Worker and projection priced apart.
const bytes = 700, seconds = 30 * 86400, GB = 1e9
const billing = { k2Produced: 0.04, k2Consumed: 0.04, k2Retained: 0.02,
  sql: 0.04, json: 0.03, parquet: 0.06, allowanceGB: 50 }
const caps = { k2AccountGB: 10, k2StreamMBps: 30, k2Streams: 20, pipelineStreamMBps: 1000 }
const rates = [1, 10, 100, 1000, 10000, 100000, 1000000]
function estimate(rate) {
  const GBperMonth = rate * bytes * seconds / GB
  const MBps = rate * bytes / 1e6
  const over = Math.max(GBperMonth - billing.allowanceGB, 0)
  const K2 = [1, 24, 168].map(hours => {
    const retainedGB = rate * bytes * hours * 3600 / GB
    const price = readers => GBperMonth * (billing.k2Produced + readers * billing.k2Consumed) +
      retainedGB * billing.k2Retained
    return { hours, retainedGB, overBetaStorage: retainedGB > caps.k2AccountGB,
      betaUSD: 0, projectedOneReadUSD: price(1), projectedFourReadsUSD: price(4) }
  })
  const k2StreamsAtPeak = Math.ceil(MBps / caps.k2StreamMBps)
  return { rate, MBps, GBperMonth, k2StreamsAtPeak, overStreamCount: k2StreamsAtPeak > caps.k2Streams,
    pipelineStreamsAtPeak: Math.ceil(MBps / caps.pipelineStreamMBps),
    pipelineJSON: over * (billing.sql + billing.json), pipelineParquet: over * (billing.sql + billing.parquet),
    marginalJSON: GBperMonth * (billing.sql + billing.json), marginalParquet: GBperMonth * (billing.sql + billing.parquet),
    K2 }
}
const cases = rates.map(estimate)
const capacity = [1, 4, caps.k2Streams].map(streams => ({
  streams, burstRecordsPerSec: Math.floor(streams * caps.k2StreamMBps * 1e6 / bytes),
  maxSecondsAtFullRateBefore10GB: caps.k2AccountGB * 1000 / (streams * caps.k2StreamMBps),
}))
const retention = [1, 24, 168].map(hours => ({
  hours, maxSustainedRecordsPerSec: Math.floor(caps.k2AccountGB * GB / (hours * 3600 * bytes)),
}))
assert.equal(cases[2].GBperMonth, 181.44)
assert.equal(cases[3].K2[0].overBetaStorage, false)
assert.equal(cases[4].K2[0].overBetaStorage, true)
assert.equal(cases.at(-1).k2StreamsAtPeak, 24)
assert.equal(retention[0].maxSustainedRecordsPerSec, 3968)
console.log(JSON.stringify({ asOf: '2026-12-17', bytes, seconds, billing, caps, capacity, retention, cases },
  (_, v) => typeof v === 'number' ? +v.toFixed(6) : v, 2))
