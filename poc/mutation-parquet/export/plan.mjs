// Offline planning arithmetic. No Cloudflare calls. Costs are prorated beyond shared allowances.
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const day = 86400, month = 30 * day, GB = 1e9
export const defaults = {
  share: 0.25, headroom: 0.2, slots: 2, holdSec: 1, bytesPerSec: 10e6,
  accountStartsPerMinute: 10, startsPerVerifiedExport: 1,
  callsPerExport: 1, databaseZipBytes: 1e6, mutationBytes: 700,
  meanChangesPerObjectSec: 0.001, hotShare: 0.10, hotTraffic: 0.80,
  hotSec: 60, coldSec: 900, logHours: 24, logZipBytesPerEvent: 400,
  r2GBMonth: 0.015, exportUSDPerMillion: 0,
}

export function plan(overrides = {}) {
  const p = { ...defaults, ...overrides }
  for (const [key,v] of Object.entries(p)) {
    assert(Object.hasOwn(defaults,key) && Number.isFinite(v) && v >= 0, 'invalid ' + key)
    if (!['headroom','exportUSDPerMillion','r2GBMonth'].includes(key)) assert(v > 0, key)
  }
  assert(p.share <= 1 && p.headroom < 1 && p.hotShare < 1 && p.hotTraffic < 1)
  assert(p.slots >= 1 && Number.isInteger(p.slots) && p.callsPerExport >= 1 && p.coldSec >= p.hotSec)
  assert(p.startsPerVerifiedExport >= 1)
  function budget(share) {
    const reservedCallsSec = 1200 / 300 * share * (1 - p.headroom)
    const startsPerMinute = p.accountStartsPerMinute * share * (1 - p.headroom)
    const startBoundSec = Math.min(startsPerMinute / 60, reservedCallsSec / p.callsPerExport, p.slots / p.holdSec)
    const jobsSec = startBoundSec / p.startsPerVerifiedExport
    const stateCapacity = Math.min(jobsSec, p.bytesPerSec / p.databaseZipBytes)
    return { reservedCallsSec, startsPerMinute, startBoundSec, jobsSec, stateCapacity }
  }
  const shared = budget(p.share), exclusive = budget(1)
  const { jobsSec, stateCapacity } = shared
  const cases = [10,100,1000,10000,100000].map(objects => {
    const changesSec = objects * p.meanChangesPerObjectSec
    const hot = Math.min(objects-1, Math.max(1, Math.round(objects * p.hotShare)))
    const groups = [
      { count: hot, rate: changesSec * p.hotTraffic / hot, sec: p.hotSec },
      { count: objects-hot, rate: changesSec * (1-p.hotTraffic) / (objects-hot), sec: p.coldSec },
    ]
    function usage(stretch, withLog, every = false) {
      let exportsSec = 0, bytesSec = 0, latestBytes = 0
      const intervals = groups.map(({ count, rate, sec }) => {
        const cadence = (every ? p.hotSec : sec) * stretch
        const dirty = every ? 1 : -Math.expm1(-rate * cadence)
        const logSec = p.logHours * 3600
        // Conditional mean retained rows when the most recent cadence was dirty.
        const retained = rate * (logSec + Math.min(cadence, logSec) * (1 / dirty - 1))
        const zip = p.databaseZipBytes + (withLog ? retained * p.logZipBytesPerEvent : 0)
        exportsSec += count * dirty / cadence
        bytesSec += count * dirty * zip / cadence
        latestBytes += count * zip
        return { count, rate, cadence, dirty, zip }
      })
      return { intervals, exportsSec, startsPerMinute: 60 * exportsSec * p.startsPerVerifiedExport, bytesSec, latestBytes,
        load: Math.max(exportsSec / jobsSec, bytesSec / p.bytesPerSec) }
    }
    function mode(withLog, every = false) {
      const demand = usage(1, withLog, every)
      let lo = 1, hi = Math.max(1, demand.load)
      while (usage(hi, withLog, every).load > 1) hi *= 2
      for (let i=0; i<64; i++) {
        const mid = (lo+hi)/2
        if (usage(mid,withLog,every).load > 1) lo = mid
        else hi = mid
      }
      const u = usage(hi, withLog, every)
      const transferredGB = u.bytesSec * month / GB
      const putUSD = u.exportsSec * month * 4.5 / 1e6
      return { ...u, requestedLoad: demand.load, requestedExportsSec: demand.exportsSec,
        nominalLogWindowFits: withLog ? u.intervals.every(t => t.cadence + p.holdSec < p.logHours*3600) : null,
        transferredGB, amplification: u.bytesSec / (changesSec * p.mutationBytes),
        exportUSD: u.exportsSec * month * p.exportUSDPerMillion / 1e6,
        r2LatestUSD: putUSD + u.latestBytes / GB * p.r2GBMonth,
        r2RetainEverySnapshot30dUSD: putUSD + transferredGB * p.r2GBMonth }
    }
    const logGB = changesSec * p.mutationBytes * month / GB
    return { objects, changesSec, logGB, archive30dStorageUSD: logGB * p.r2GBMonth,
      fixed: [1,0.1,0.01].map(fraction => {
        const dirty = Math.ceil(objects * fraction)
        return { fraction, dirty, minCycleSec: dirty / stateCapacity,
          exclusiveMinCycleSec: dirty / exclusive.stateCapacity, changedOwnersSecAt60s: dirty/60 }
      }),
      rates: [0.01,1,100].map(factor => {
        const dirty = groups.reduce((n,g) => n + g.count * -Math.expm1(-60 * factor * g.rate),0)
        return { changesSec: changesSec * factor, dirtyPercent60s: 100 * dirty / objects,
          demandSec: dirty / 60, fits: dirty <= 60 * stateCapacity }
      }),
      pollAll: mode(false,true), dirtyState: mode(false), dirtyWithLog: mode(true) }
  })
  return { assumptions: p, ...shared, exclusive, cases }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = plan(JSON.parse(process.argv[2] ?? '{}'))
  console.log(JSON.stringify(result, (_,v) => typeof v === 'number' ? +v.toFixed(8) : v, 2))
}
