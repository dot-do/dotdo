import { activeGBSeconds, bill, recommend } from './index.mjs'

const month = 86400 * 30
const zero = {
  workerRequests: 0, workerCpuMs: 0, doRequests: 0, doGBSeconds: 0,
  sqlReads: 0, sqlWrites: 0, sqlGB: 0, r2Writes: 0, r2Reads: 0, r2GB: 0,
}
const full = {
  workerRequests: 10e6, workerCpuMs: 30e6, doRequests: 1e6, doGBSeconds: 400000,
  sqlReads: 25e9, sqlWrites: 50e6, sqlGB: 5, r2Writes: 1e6, r2Reads: 10e6, r2GB: 10,
}
const scale = (m, n) => Object.fromEntries(Object.entries(m).map(([k,v]) => [k, v*n]))

export function fixture(kind = 'sql') {
  const hot = kind === 'sql', busy = kind === 'wall'
  const calls = hot ? 5 * month : month / 1000
  const gateway = { workerRequests: calls, workerCpuMs: calls }
  const managed = {
    ...zero, ...gateway, doRequests: calls,
    doGBSeconds: activeGBSeconds([[0, hot || busy ? month : calls * .05]]),
    sqlWrites: calls * (hot ? 200 : 1), sqlReads: calls * (hot ? 800 : 3), sqlGB: hot ? 4 : .0002,
  }
  const self = {
    ...zero, ...gateway, workerCpuMs: 2 * calls,
    r2Writes: calls, r2Reads: calls, r2GB: 2 * managed.sqlGB,
  }
  const safe = { cpuMsPerSec: 700, memoryMB: 2048, diskGB: 60, rps: 100, readsPerSec: 20000, writesPerSec: 5000 }
  const peak = hot
    ? { cpuMsPerSec: 200, memoryMB: 256, diskGB: 10, rps: 15, readsPerSec: 12000, writesPerSec: 3000 }
    : { cpuMsPerSec: 5, memoryMB: 32, diskGB: .01, rps: 1, readsPerSec: 3, writesPerSec: 1 }
  return {
    id: 'synthetic/one', current: 'managed', epoch: 1, lastMove: null, complete: true,
    eligible: { privacy: true, slo: true, parity: true, recovery: true },
    other: { ...full }, managed, self, moveUSD: 25, returnUSD: 30,
    host: {
      safe, peak, free: scale(safe, 0), canAdd: true, nodeUSD: 45, opsUSD: 15,
      networkGB: calls * 4096 / 1e9, usdPerGB: .05,
      readOps: calls * 2, writeOps: calls * 5, usdPerMReads: .02, usdPerMWrites: .05,
    },
  }
}

export function demo() {
  const sql = fixture(), wall = fixture('wall'), tiny = fixture('tiny')
  const fleet = scale(tiny.managed, 10000)
  let previous
  const trace = Array.from({ length: 11 }, (_, i) => {
    const epoch = i + 1
    // Independent simulated registry confirmations at epochs 4 and 11.
    const current = epoch >= 4 && epoch <= 10 ? 'self' : 'managed'
    const lastMove = epoch >= 11 ? 11 : epoch >= 4 ? 4 : null
    const d = recommend({ ...(epoch <= 4 ? sql : tiny), current, lastMove, epoch, previous })
    previous = d.state
    return { epoch, current, streak: d.state.streak, recommendation: d.recommendation, reason: d.reason }
  })
  return {
    synthetic: true, currency: 'USD', hotSQL: recommend(sql).comparison,
    wall: recommend(wall).comparison, tiny: recommend(tiny).comparison,
    tinyFleet10000: { managed: fleet, fleetAlone: bill(fleet) }, trace,
  }
}
if (import.meta.main) console.log(JSON.stringify(demo(), (k,v) => typeof v === 'number' ? +v.toFixed(6) : v, 2))
