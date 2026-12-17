import assert from 'node:assert/strict'
import { cpus } from 'node:os'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { Miniflare } from 'miniflare'
import { fields, limits } from './codec.mjs'

const entryPoints = [fileURLToPath(new URL('./worker.mjs', import.meta.url))]
const script = (await build({ entryPoints, bundle: true, format: 'esm', write: false, target: 'es2022' })).outputFiles[0].text
const mf = new Miniflare({ host: '127.0.0.1', port: 0, cf: false, script, modules: true, compatibilityDate: '2026-07-01' })
const money = n => +n.toFixed(2)
const trials = []
try {
  for (const shape of ['k2', 'small', 'text']) {
    const configs = [[0, 1], [1, 100], [2, 100], [3, 10], [3, 50], [3, 100], [4, 100]]
    const seen = new Map()
    for (let round = 0; round < 4; round++) {
      for (const [v, width] of round % 2 ? configs.toReversed() : configs) {
        const start = performance.now()
        const res = await mf.dispatchFetch('http://local.test/', { method: 'POST', body: JSON.stringify({ shape, v, width }) })
        assert.equal(res.status, 200)
        const stats = await res.json()
        const ms = money(performance.now() - start)
        assert.equal(stats.recovered, 5000)
        assert.equal(stats.inputBytes + stats.rows, stats.ndjsonBytes)
        assert.equal(stats.ndjsonBytes + stats.sends, stats.requestBytes)
        const key = v + '-' + width
        if (!round) seen.set(key, { stats, times: [] })
        else {
          assert.deepEqual(stats, seen.get(key).stats)
          seen.get(key).times.push(ms)
        }
      }
    }
    for (const { stats, times } of seen.values()) {
      const costs = []
      for (const perSecond of [1, 10, 100, 1000, 10000, 100000, 1000000]) {
        const ratio = perSecond * 30 * 86400 / 5000 / 1e9
        const inputGB = stats.inputBytes * ratio, outputGB = stats.ndjsonBytes * ratio
        const usd = Math.max(0, inputGB - 50) * 0.04 + Math.max(0, outputGB - 50) * 0.03
        costs.push({ perSecond, inputGB: money(inputGB), outputGB: money(outputGB), usd: money(usd) })
      }
      trials.push({ ...stats, inputPerMember: +((stats.inputBytes / 5000).toFixed(4)),
        roundTripMs: times, medianMs: times.toSorted((a, b) => a - b)[1], costs })
    }
  }
} finally { await mf.dispose() }
console.log(JSON.stringify({
  node: process.version, cpu: cpus()[0].model, fields, limits,
  timing: 'Local Miniflare wall time for 5000 fixtures, pack, JSON serialization, simulated NDJSON sink, unpack and exact readback. One warm-up then three samples. No provider calls.',
  billing: 'One SQL pass-through. Input is summed serialized record bytes, output adds LF per record. 30 days, decimal GB, $0.04/GB SQL and $0.03/GB JSON above separate unused 50 GB allowances. No added metadata, RPC, R2, CPU or retries.',
  trials,
}, null, 2))
