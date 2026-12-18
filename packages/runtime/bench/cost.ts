import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import {confirmEndurance,confirmMeasurements,isEndurance} from '../preview/usage.ts'

// Frozen public paid rates for the December 2026 pilots. Inputs are individual
// counts, CPU ms, GB-s, decimal GB or GB-months. See COSTS.md for sources.
const M=1_000_000, GB=1_000_000_000
const rate={
  workerRequests:.30/M,workerCpuMs:.02/M,
  doRequests:.15/M,doGBSeconds:12.50/M,sqlReads:.001/M,sqlWrites:1/M,sqlGBMonths:.20,
  r2A:4.50/M,r2B:.36/M,r2GBMonths:.015,queueOps:.40/M,
  transformGB:.04,jsonSinkGB:.03,icebergSinkGB:.06,basinSqlGB:.0025,
  catalogOps:9/M,catalogCompactionGB:.005,catalogCompactionObjects:2/M,
} as const
type Meter=keyof typeof rate
type Usage=Partial<Record<Meter,number>>
const rounded={
  doRequests:[M,M],doGBSeconds:[400_000,M],sqlReads:[25_000*M,M],sqlWrites:[50*M,M],sqlGBMonths:[5,1],
  r2A:[M,M],r2B:[10*M,M],r2GBMonths:[10,1],
} as const
type Rounded=keyof typeof rounded
const common:Meter[]=['workerRequests','workerCpuMs','r2A','r2B','r2GBMonths','transformGB']
const serving:Meter[]=[...common,'doRequests','doGBSeconds','sqlReads','sqlWrites','sqlGBMonths','queueOps','jsonSinkGB']
const analytics:Meter[]=[...common,'icebergSinkGB','basinSqlGB','catalogOps','catalogCompactionGB','catalogCompactionObjects']
const hash=(s:string)=>createHash('sha256').update(s).digest('hex')
const money=(v:number)=>Number(v.toPrecision(13))

type Row=Record<string,unknown>
function obj(v:unknown):Row {
  assert(v && typeof v==='object' && !Array.isArray(v),'invalid record')
  return v as Row
}
function list(v:unknown):Row[] {
  assert(Array.isArray(v),'expected list')
  return v.map(obj)
}
function number(v:unknown) {
  assert(typeof v==='number' && Number.isFinite(v) && v>=0 && v<=Number.MAX_SAFE_INTEGER,'invalid meter')
  return v
}
function count(v:unknown) {
  assert(Number.isSafeInteger(v),'expected integer counter')
  return number(v)
}
const counter=(v:unknown)=>v==null?null:count(v)
const sum=(items:Row[],k:string)=>count(items.reduce((total,item)=>total+count(item[k]),0))

// Compute the change for one dimension on one account in one billing period.
// The before amount includes the account's allowance already consumed.
export function blockDelta(meter:Rounded,before:number,increment:number) {
  const [included,block]=rounded[meter]
  const blocks=(usage:number)=>Math.ceil(Math.max(0,usage-included)/block)
  return money((blocks(number(before)+number(increment))-blocks(before))*block*rate[meter])
}

function gross(usage:Usage) {
  const meters=Object.keys(usage) as Meter[]
  return money(meters.reduce((total,m)=>total+number(usage[m])*rate[m],0))
}

function assumptions(branches:boolean,seconds:number,window?:ReturnType<typeof confirmEndurance>['profile']) {
  // Reproduce the pilot envelope including its higher prospective R2 rate.
  const scenario=window ? (()=>{
    const {activeGBSeconds,...input}=window.meters
    return {...input,doGBSeconds:activeGBSeconds,workerCpuMs:input.workerRequests*window.limits.cpuMs}
  })() : {
    workerRequests:500,workerCpuMs:500*10_000,doRequests:25_000,
    doGBSeconds:(branches?8:7)*number(seconds)*.128,sqlWrites:50_000,sqlReads:500_000,
    r2A:30_000,r2B:180_000,queueOps:3000,transformGB:.02,jsonSinkGB:.02,
    sqlGBMonths:.1,r2GBMonths:.1,
  }
  let roundedAtBoundaryUSD=0
  for (const m of Object.keys(rounded) as Rounded[]) {
    roundedAtBoundaryUSD+=blockDelta(m,rounded[m][0],scenario[m])
  }
  return {scenario,grossUSD:gross(scenario),
    pilotRateUSD:money(gross(scenario)+(.0185-rate.r2GBMonths)*scenario.r2GBMonths),
    roundedMetersOnlyUSD:{allowancesUnused:0,eachAtAllowance:money(roundedAtBoundaryUSD)},
    enforcedAccountCap:false}
}

function scoped(sidecar:unknown,started:string,allowed:Meter[]) {
  const result:Usage={}
  if (sidecar==null) return {result,sourceHash:null}
  const s=obj(sidecar)
  assert(s.started===started && typeof s.source==='string' && s.source.trim(),'wrong measurement window or missing source')
  for (const [k,v] of Object.entries(obj(s.usage))) {
    assert(allowed.includes(k as Meter),'unknown or inapplicable measurement')
    if (v!=null) result[k as Meter]=number(v)
  }
  return {result,sourceHash:hash(s.source)}
}

function charges(allowed:Meter[],started:string,proxy:Usage,sidecar?:unknown) {
  const {result,sourceHash}=scoped(sidecar,started,allowed)
  const selected={...proxy,...result}
  const lines=allowed.map(meter=>{
    const quantity=selected[meter]??null
    return {meter,quantity,rateUSD:money(rate[meter]),grossUSD:quantity===null?null:money(quantity*rate[meter]),
      basis:result[meter]!=null?'scoped':proxy[meter]!=null?'conditional':'unknown'}
  })
  return {priceDate:'2026-12-17',sourceHash,lines,
    missing:lines.filter(x=>x.basis!=='scoped').map(x=>x.meter),
    scopedSubtotalUSD:Object.keys(result).length ? gross(result) : null,
    conditionalSubtotalUSD:gross(selected),
    allInUSD:null,invoiceUSD:null,scoreEligible:false}
}

function sqlCounters(sql:Row) {
  if (sql.complete!==true) return null
  assert(Array.isArray(sql.issues) && !sql.issues.length,'inconsistent SQL continuity')
  const owner=obj(sql.ownerSql), registry=obj(sql.registrySql), usage=obj(sql.usage)
  const reads=count(owner.rowsRead)+count(registry.rowsRead)
  const writes=count(owner.rowsWritten)+count(registry.rowsWritten)
  return {reads,writes,ownerReads:count(owner.rowsRead),ownerWrites:count(owner.rowsWritten),
    registryReads:count(registry.rowsRead),registryWrites:count(registry.rowsWritten),
    commits:count(usage.commits),alarms:count(usage.alarms),sends:count(usage.sends),sendRows:count(usage.sendRows),
    replays:count(usage.replays),versionBytes:count(usage.versionBytes)}
}

function screenCounters(screen:Row) {
  const result=obj(screen.result)
  const meters=obj(result.meters)
  const pubs=list(screen.publications)
  const io:Row[]=[]
  for (const p of pubs) {
    const parts=list(p.partitions)
    assert(p.complete===true && count(p.dispatches)===parts.length,'incomplete publication')
    // The coordinator already includes the source audit. Query ranges and
    // footer bytes are subsets, not additional operations.
    io.push(obj(p.coordinator),...parts)
  }
  const sql=sqlCounters(obj(screen.sql))
  return {verified:count(result.verified),accepted:count(result.accepted),offered:count(result.offered),
    exact:result.exact===true,passed:result.pass===true,p99Ms:result.p99Ms==null?null:number(result.p99Ms),
    sql,projectionReads:sum(io,'reads'),projectionPutAttempts:sum(io,'putAttempts'),
    projectionPutBytes:sum(io,'putBytes'),publications:pubs.length,syncAttempts:count(meters.sync),
    dispatches:sum(pubs,'dispatches'),archiveReads:count(meters.archiveReads),archiveLists:count(meters.archiveSnapshots),
    archiveBytes:count(meters.archiveReadBytes),segmentReads:counter(meters.segmentReads),segmentBytes:counter(meters.segmentReadBytes),
    queryReads:count(meters.queryReads),retries:count(meters.retries)}
}

function sinkCounters(proof:unknown,sealed:boolean,notices:unknown) {
  if (!proof) return null
  const p=obj(proof)
  const files=list(p.files)
  const seen=count(p.unique)+count(p.duplicates)
  assert.equal(sum(files,'rows'),seen,'sink occurrence mismatch')
  const delivery=sealed?list(notices):files
  const segments=sealed?delivery.flatMap(f=>list(f.notices)):[]
  if (sealed) assert(segments.length===files.length && sum(segments,'count')===seen &&
    sum(segments,'bytes')===sum(files,'bytes'),'inconsistent segment totals')
  const serialized=sealed?segments.reduce((n,item)=>{
    const payload=JSON.stringify(item,Object.keys(item).sort())
    return n+Buffer.byteLength(JSON.stringify({payload}))+1
  },0):null
  return {positions:count(p.unique),duplicates:count(p.duplicates),complete:p.complete===true,
    files:delivery.length,sinkBytes:sum(delivery,'bytes'),decodedBytes:sealed?null:sum(files,'decodedBytes'),
    noticeWireProxyBytes:serialized,segmentOccurrences:sealed?files.length:null,
    privateBytesWithRepetitions:sealed?sum(files,'bytes'):null}
}

function teardown(v:unknown) {
  const flags=Object.values(obj(v))
  return flags.length>0 && flags.every(value=>value===true)
}

function basin(report:Row,started:string,sidecar?:unknown) {
  const samples=list(report.samples)
  const success=samples.filter(s=>count(s.status)===200 && s.code==null)
  const scanned=sum(success,'bytesScanned')
  const withMinimum=success.reduce((n,s)=>n+Math.max(count(s.bytesScanned),10*M),0)
  const sent=count(report.deliveryBytes)
  const proxy:Usage={workerRequests:count(report.senderRequests),basinSqlGB:withMinimum/GB,
    transformGB:sent/GB,icebergSinkGB:sent/GB}
  return {started,scenario:'analytics',teardownVerified:teardown(report.cleanup) && !!report.verifiedCleanup,
    observed:{senderRequests:count(report.senderRequests),controllerRequests:count(report.requests),
      deliveryBytes:sent,rowsSent:count(report.deliveryCount),deletedObjects:counter(report.objectCount),
      deletedBytes:counter(report.objectBytes),sqlAttempts:samples.length,successes:success.length,
      failed:samples.length-success.length,scannedBytes:scanned,successBytesWithMinimum:withMinimum},
    priorEstimateUSD:number(report.estimatedSqlAndPipelineUSD),
    conditionalSqlAndPipelineUSD:money(withMinimum*rate.basinSqlGB/GB + sent*(rate.transformGB+rate.icebergSinkGB)/GB),
    prices:charges(analytics,started,proxy,sidecar),
    caveats:['Only successful statements incur the query minimum.',
      'Serialized delivery bytes proxy both transform and uncompressed Iceberg output.',
      'Catalog, compaction and storage need their own meters. This is a separate replay.']}
}

export function analyze(input:unknown,sidecar?:unknown) {
  const r=obj(input)
  const started=r.started
  assert(typeof started==='string' && Number.isFinite(Date.parse(started)) && started.endsWith('Z'),'invalid pilot start')
  const endurance=isEndurance(r)?confirmEndurance(r):null
  if (sidecar!=null && (endurance || obj(sidecar).profile==='endurance')) {
    assert(endurance,'wrong profile for scoped measurements')
    confirmMeasurements(r,obj(sidecar))
  }
  if (!endurance && r.samples && r.senderRequests!=null) return basin(r,started,sidecar)
  const scenario=r.scenario??'acceptance'
  assert(typeof scenario==='string' && /^[a-z-]{1,32}$/.test(scenario),'invalid scenario')
  const events=list(r.events)
  const details=(stage:string)=>events.find(e=>e.stage===stage)?.details
  const limits=obj(r.limits)
  const stats=obj(r.stats)
  const inventory=obj(r.inventory)
  if (sidecar!=null && obj(sidecar).inventorySHA256!==undefined) {
    const ref=obj(sidecar).inventorySHA256
    assert(typeof ref==='string' && /^[a-f0-9]{64}$/.test(ref) && ref===inventory.inventorySHA256,
      'pilot inventory mismatch')
  }
  const counters=obj(inventory.counts)
  const bounded=details('bounded screen')
  const screen=bounded?screenCounters(obj(bounded)):null
  const raw=bounded?obj(obj(bounded).result):null
  const validation=details('independent sink and shadow parity')??details('branch history and pinned graph verified')
  const proof=raw?.finalProof??(validation?obj(validation).proof:null)
  const sink=sinkCounters(proof,scenario==='sealed',raw?.noticeProof)
  const requests=count(stats.requests)
  const anonymous=counter(counters.anonymousRequests)
  const measured={requests,anonymous,mutationAttempts:count(stats.mutations),httpRetries:counter(stats.retries),
    requestBytes:count(stats.bytes),queryReads:count(stats.queryReads),queryBytes:count(stats.queryBytes),
    controlRequests:count(inventory.controlRequests),controllerReadsBytes:count(inventory.bytesRead),
    deletedObjects:counter(counters.objectsDeleted),deletedBytes:counter(counters.objectBytes)}
  const window=Date.parse(String(inventory.verified))-Date.parse(started)
  if (!endurance) assert(count(limits.seconds)===900,'unexpected pilot envelope')
  const context=assumptions(scenario==='branches',count(limits.seconds),endurance?.profile)
  const proxy:Usage={workerRequests:requests+(anonymous??0),r2B:measured.queryReads}
  const warnings=[
    'Request attempts, cursor rows and projection operations proxy a subset of billing meters.',
    'No account headroom, per-resource invoice, observer spend, recovery horizon or retained history charges.',
    'Duration assumes all configured objects active for the indicated interval. It is not measured.',
  ]
  let sustained=null
  if (endurance) {
    assert(!screen && !sink,'mixed measurement profiles')
    const result=obj(endurance.result)
    const m=obj(result.meters)
    const sql=sqlCounters(obj(result.sql))
    sustained={verified:count(result.verified),offered:count(result.offered),accepted:count(result.accepted),
      seconds:count(result.seconds),exact:result.exact===true,passed:result.pass===true,
      p99Ms:result.p99Ms==null?null:number(result.p99Ms),sql,cuts:count(result.cuts),
      retries:count(m.retries),compactions:count(m.compactions),archiveLists:count(m.archiveLists),
      archiveReads:count(m.archiveReads),archiveBytes:count(m.archiveBytes),
      observerProcessCpuMicros:obj(result.observerProcessCpuMicros)}
    if (sql) {proxy.sqlReads=sql.reads;proxy.sqlWrites=sql.writes}
    else warnings.push('Wake or counter discontinuity. SQL proxy withheld.')
    proxy.r2A=sustained.archiveLists
    proxy.r2B=measured.queryReads+sustained.archiveReads
    warnings.push('The HTTP and archive counters exclude projector I/O, background reconciliation and cleanup.',
      'Archive bytes include repeated compressed reads. Neither pipeline quantity is inferred from them.',
      'Local observer CPU is separate from Worker CPU. An admission profile is not a verified cost comparison.')
  }
  if (screen) {
    if (screen.sql) {
      proxy.sqlReads=screen.sql.reads
      proxy.sqlWrites=screen.sql.writes
    } else warnings.push('Wake or counter discontinuity. SQL proxy withheld.')
    if (screen.queryReads!==measured.queryReads) warnings.push('Query counters differ. Use HTTP response counters only.')
    if (screen.syncAttempts!==screen.publications) warnings.push('Publications exclude unsuccessful sync attempts and background work.')
    proxy.r2A=screen.projectionPutAttempts+screen.archiveLists
    proxy.r2B=measured.queryReads+screen.projectionReads+screen.archiveReads+(screen.segmentReads??0)
    if (screen.exact) assert(screen.verified===screen.offered && screen.verified===screen.accepted &&
      sink?.complete && sink.positions===screen.verified,'inconsistent screen counts')
  }
  if (sink) {
    const asBytes=number(sink.decodedBytes??sink.noticeWireProxyBytes)
    proxy.transformGB=asBytes/GB
    proxy.jsonSinkGB=asBytes/GB
    warnings.push('Decoded or reconstructed JSON is a proxy for each pipeline dimension. Confirm whether passthrough SQL is charged.')
  }
  if (scenario==='sealed' || scenario==='direct')
    warnings.push('Private uploads, conditional retries and projector segment fetches require additional counters.')
  let prices=charges(serving,started,proxy,sidecar)
  if (prices.sourceHash) warnings.push('Scoped values override overlapping estimates. Check sampling, delays and coverage.')
  const conflicts=prices.lines.filter(line=>line.basis==='scoped' && line.quantity!==null &&
    ['sqlReads','sqlWrites','r2A','r2B','workerRequests'].includes(line.meter) &&
    line.quantity<(proxy[line.meter]??0)).map(line=>line.meter)
  if (conflicts.length) warnings.push('Scoped totals below application proxies: '+conflicts.join(', '))
  if (endurance && conflicts.length) {
    const supplied=obj(sidecar)
    const usage={...obj(supplied.usage)}
    for (const key of conflicts) delete usage[key]
    prices=charges(serving,started,proxy,{...supplied,usage})
    warnings.push('Conflicting dimensions use conditional application counts pending reconciliation.')
  }
  const publicationTradeoff=screen && screen.sql ? {
    cursorWritesPerCommit:screen.sql.commits ? screen.sql.writes/screen.sql.commits : null,
    unchangedCursorWritesGrossUSD:money(screen.sql.writes*rate.sqlWrites),
    minimumControlUSDFor10xWithTheseWrites:money(10*screen.sql.writes*rate.sqlWrites),
    deliveryOnlyBreakEvenBytesPerPrivatePutGet:Math.ceil((rate.r2A+rate.r2B)*GB/rate.jsonSinkGB),
    bothPipelineDimensionsBreakEvenBytesPerPrivatePutGet:Math.ceil((rate.r2A+rate.r2B)*GB/(rate.jsonSinkGB+rate.transformGB)),
  } : null
  const perMillion=screen?.exact && screen.verified>0 ?
    money(prices.conditionalSubtotalUSD*M/screen.verified) : null
  const elapsed=Number.isFinite(window) && window>0 ? window/1000 : null
  const assumedObjects=screen || sustained?3:scenario==='branches'?8:7
  const duration=elapsed===null?null:money(elapsed*.128*assumedObjects)
  return {started,scenario,
    rejected:!!details('rejected') || screen?.passed===false || sustained?.passed===false,
    teardownVerified:!!inventory.verified && teardown(inventory.cleanup),
    observed:{...measured,screen,sink,sustained,windowSeconds:elapsed},
    controls:{clientRequests:count(limits.clientRequests),mutationAttempts:count(limits.attemptedMutations),
      requestBytes:count(limits.requestBytes),seconds:count(limits.seconds),
      withinClientLimits:requests<=count(limits.clientRequests) && measured.mutationAttempts<=count(limits.attemptedMutations) &&
        measured.requestBytes<=count(limits.requestBytes) && (limits.queryReads===undefined || measured.queryReads<=count(limits.queryReads))},
    declaredEstimateUSD:r.estimatedUSD==null?null:number(r.estimatedUSD),envelope:context,
    conditionalDuration:{assumedObjects,activeEntireWindowGBSeconds:duration,
      grossUSD:duration===null?null:money(duration*rate.doGBSeconds)},
    prices,publicationTradeoff,conditionalSubtotalPerMillionVerifiedUSD:perMillion,caveats:warnings}
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  assert(process.argv.length===3 || process.argv.length===4,
    'Usage: node bench/cost.ts <pilot-or-analytics-receipt.json> [scoped-meters.json]')
  const load=(path:string):unknown=>JSON.parse(readFileSync(path,'utf8'))
  console.log(JSON.stringify(analyze(load(process.argv[2]),process.argv[3]?load(process.argv[3]):undefined),null,2))
}
