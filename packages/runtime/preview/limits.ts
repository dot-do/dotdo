import assert from 'node:assert/strict'

// Caller reuses the same serialized request, abort signal and idempotency
// key. Never turn overload, a business rejection or a denial into a retry.
export async function transient(response:Response) {
  const html=response.headers.get('content-type')?.startsWith('text/html')
  if (!(html?[404,500,502,503,504].includes(response.status):
        response.status===409 || response.status>=500)) return false
  const text=await response.clone().text()
  if (/overload|rate[ -]?limit|too many requests|exceeded.*limit|quota/i.test(text)) return false
  // Operator-only Worker diagnostics use 409 even for platform errors.
  return html || /^preview: (?:internal error|Network connection lost)(?:;|$)/i.test(text)
}

export const horizon = 4380
const rollingLimit=1100
export function controllerPlan(seconds:number) {
  assert(seconds===120 || seconds===3600,'invalid controller profile')
  const requests=seconds===3600?1200:720
  return {requests,total:requests+680,rolls:seconds===3600?400:125}
}

// One timestamp for each reserved pre-cleanup request, including failed
// requests, pagination and retries. Use a closed five-minute interval.
export function validHourlyCalls(times:unknown,count:number,start:number,end:number) {
  return Array.isArray(times) && times.length===count && count<=controllerPlan(3600).requests &&
    Number.isSafeInteger(start) && Number.isSafeInteger(end) && end>=start &&
    times.every((at,i)=>Number.isSafeInteger(at) && at>=(i?times[i-1]:start) && at<=end &&
      (i<rollingLimit || at-times[i-rollingLimit]>300_000))
}

export function admission(seconds:number) {
  assert([120,3600].includes(seconds),'expected two minutes or one hour')
  const long=seconds===3600
  const plan=controllerPlan(seconds)
  const limits={
    seconds:long?horizon:900,clientRequests:long?8000:600,attemptedMutations:long?4320:180,
    requestBytes:(long?24:4)<<20,queryReads:long?60000:4000,controllerRequests:plan.requests,
    ...(long && {controllerTotalRequests:plan.total,controllerRequestsPerFiveMinutes:rollingLimit,maxRolls:plan.rolls}),
    controllerBytes:64<<20,maxEvidenceBytes:512<<20,rate:1,intervalMs:15000,
    maxArchiveBytes:64<<20,offerSeconds:seconds,cpuMs:1000,
  }
  // Reprice all work after the experiment. This is a conservative admission
  // estimate at public paid rates before account rounding and allowances.
  const meters={workerRequests:limits.clientRequests+100,doRequests:long?160000:18000,
    activeGBSeconds:limits.seconds*3*.128,sqlWrites:long?180000:25000,sqlReads:long?3e6:3e5,
    r2A:long?45_000:8_000,r2B:long?240_000:40_000,queueOps:5000,transformGB:.1,jsonSinkGB:.1,
    r2GBMonths:.2,sqlGBMonths:.2}
  const estimatedUSD=(meters.workerRequests*(.30+.02*limits.cpuMs)+meters.doRequests*.15+
    meters.activeGBSeconds*12.50+meters.sqlWrites+meters.sqlReads*.001+meters.r2A*4.5+meters.r2B*.36+
    meters.queueOps*.4)/1e6+meters.transformGB*.04+meters.jsonSinkGB*.03+
    meters.sqlGBMonths*.2+meters.r2GBMonths*.0185
  assert(estimatedUSD<1)
  return {limits,meters,estimatedUSD}
}

export function guard(limits:ReturnType<typeof admission>['limits'],
  counts:{requests:number,mutations:number,bytes:number,queryReads:number},expires:number,now=Date.now()) {
  assert(now<expires && Object.values(counts).every(n=>Number.isSafeInteger(n) && n>=0) &&
    counts.requests<=limits.clientRequests && counts.mutations<=limits.attemptedMutations &&
    counts.bytes<=limits.requestBytes && counts.queryReads<=limits.queryReads,'endurance budget')
}
