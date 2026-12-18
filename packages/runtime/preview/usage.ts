// Pure offline validation shared by capture, the scoped collector and pricing.
// No credentials, filesystem access or mutable campaign state.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {admission,controllerPlan,guard,validHourlyCalls} from './limits.ts'
import type {HostedReport} from './frontiers.ts'

// Expected wire shapes only. The assertions below decide whether evidence
// is complete and consistent enough for metering.
export type EndurancePilot=ReturnType<typeof admission> & {
  scenario:string,started:string,campaignId:string,dotdo:string,primitives:string
  stats:Record<string,number>
  events:{time:string,stage:string,details:unknown}[]
}
type Resource={kind:string,nameHash:string,idHash?:string}
type Archive=EndurancePilot & {inventory:{
  profile?:string,account:string,started:string,verified:string,bucketCreated:string,expires:number
  inventorySHA256:string,pilotSHA256:string,cleanup:Record<string,boolean>,events:string[]
  created:Resource[],namespaceHashes:string[],hourlyCalls?:number[],counts:Record<string,number>
  controlRequests:number,bytesRead:number,purge:{pending?:unknown,remaining:string,count:number,bytes:number}
}}
type Measurements={
  profile:string,started:string,inventorySHA256:string,pilotSHA256:string
  since:string,until:string,readAt:string,requests:number,diagnostics:unknown
  queries:Record<string,{querySHA256:string,responseSHA256?:string,since:string,until:string}>
  failures:Record<string,string>,rows:Record<string,Entry[]>,usage:unknown,unknown:unknown
}
const digest=(text:string)=>createHash('sha256').update(text).digest('hex')
const sha=(x:unknown)=>typeof x==='string' && /^[0-9a-f]{64}$/.test(x)
const id=(x:unknown)=>typeof x==='string' && /^[0-9a-f]{32}$/.test(x)
const counter=(x:number)=>Number.isSafeInteger(x) && x>=0
const resources=['bucket','worker','pipelines','sinks','streams','queue','dlq']
const flags=[...resources,'classes','consumer','notifications','cron']
export function isEndurance(pilot:{scenario?:unknown,inventory?:{profile?:unknown},limits?:{offerSeconds?:unknown}}) {
  return String(pilot.scenario).startsWith('endurance-') || pilot.inventory?.profile!==undefined || pilot.limits?.offerSeconds!==undefined
}

// Keep even a failed or interrupted workload for diagnosis. It must pass the
// stronger confirmation below before any provider read or price calculation.
export function captureEndurance(pilotText:string,inventoryText:string):Archive {
  const pilot=JSON.parse(pilotText)
  const receipt=JSON.parse(inventoryText)
  assert(receipt.profile==='endurance' && /^endurance-(control|compact)$/.test(pilot.scenario))
  const worker='dotdo-trial-'+receipt.seed
  const created=Object.entries(receipt.created as Record<string,{name:string,id?:string}>).map(([kind,entry])=>{
    const name=kind==='queue'||kind==='dlq' ? worker+'-'+kind :
      kind==='worker'||kind==='bucket' ? worker : 'dd_'+receipt.seed+'_'+kind
    assert(resources.includes(kind) && name===entry.name && (!entry.id || id(entry.id)))
    return {kind,nameHash:digest(name),...(entry.id && {idHash:digest(entry.id)})}
  })
  const namespaces:string[]=receipt.namespaces??[]
  assert(namespaces.every(id))
  const {hourlyCalls}=receipt
  assert(hourlyCalls===undefined || (Array.isArray(hourlyCalls) && hourlyCalls.every(counter)))
  const inventory={account:receipt.account,profile:receipt.profile,created,
    ...(hourlyCalls!==undefined && {hourlyCalls}),
    namespaceHashes:namespaces.map(digest),started:receipt.started,expires:receipt.expires,
    verified:receipt.verified,bucketCreated:receipt.created.bucket?.created,purge:receipt.purge,
    counts:receipt.counts,controlRequests:receipt.requests,bytesRead:receipt.bytesRead,
    cleanup:receipt.cleanup,events:receipt.events,inventorySHA256:digest(inventoryText),pilotSHA256:digest(pilotText)}
  for (const event of pilot.events) {
    if (event.stage==='preview ready') {
      assert.equal(event.details.name,worker)
      event.details={nameHash:digest(worker),revision:event.details.revision}
    }
    if (event.stage==='rejected') event.details={message:'incomplete endurance trial'}
    if (event.stage==='bounded window') {
      for (const head of event.details.replay?.pin?.heads??[]) {
        head.objectSHA256=digest(head.obj)
        delete head.obj
      }
    }
  }
  const result={...pilot,inventory}
  assert(receipt.verified && !receipt.failures.length && receipt.account==='Semantics.dev' &&
    !JSON.stringify(result).includes(receipt.seed),'unverified or identifying endurance evidence')
  return result
}

export function confirmEndurance(input:Record<string,unknown>) {
  const pilot=input as Archive
  const inv=pilot.inventory
  const arm=String(pilot.scenario).slice('endurance-'.length)
  assert(inv?.profile==='endurance' && inv.account==='Semantics.dev' &&
    /^endurance-(control|compact)$/.test(pilot.scenario),'unconfirmed endurance profile')
  const profile=admission(pilot.limits.offerSeconds)
  const {limits}=profile
  assert.deepEqual(pilot.limits,limits,'endurance envelope mismatch')
  assert.deepEqual(pilot.meters,profile.meters,'endurance assumptions mismatch')
  assert.equal(pilot.estimatedUSD,profile.estimatedUSD)
  const began=Date.parse(pilot.started), start=Date.parse(inv.started), end=Date.parse(inv.verified)
  assert(start>=began && start-began<90000 && inv.expires===began+limits.seconds*1000 &&
    start<end && end-start<=1000*limits.seconds+30*60_000 && Number.isFinite(Date.parse(inv.bucketCreated)),
    'endurance grant or teardown window mismatch')
  assert(sha(inv.inventorySHA256) && sha(inv.pilotSHA256) && flags.every(k=>inv.cleanup[k]===true) &&
    Object.values(inv.cleanup).every(v=>v===true) && inv.events.at(-1)?.endsWith(' cleanup verified') &&
    inv.events.some((s:string)=>s.endsWith(' endurance cleanup starting')),'unverified endurance teardown')
  const names=new Map(inv.created.map(o=>[o.kind,o]))
  assert(names.size===resources.length && inv.created.length===resources.length &&
    resources.every(k=>sha(names.get(k)?.nameHash) && (k==='bucket'||k==='worker'||sha(names.get(k)?.idHash))) &&
    names.get('worker')!.nameHash===names.get('bucket')!.nameHash &&
    inv.namespaceHashes.length===3 && new Set(inv.namespaceHashes).size===3 &&
    inv.namespaceHashes.every(sha),'incomplete resource identities')
  const counts=inv.counts
  const plan=controllerPlan(limits.offerSeconds)
  assert(counter(inv.controlRequests) && counter(counts.beforeCleanup) &&
    counts.beforeCleanup<=limits.controllerRequests && counts.beforeCleanup<inv.controlRequests &&
    inv.controlRequests<=plan.total && counter(inv.bytesRead) && inv.bytesRead<=limits.controllerBytes,
    'invalid controller budget')
  if (limits.offerSeconds===3600) {
    assert(validHourlyCalls(inv.hourlyCalls,counts.beforeCleanup,start,Math.min(end,inv.expires-1)) &&
      counter(counts.peakRolls) && counts.peakRolls<=plan.rolls,'invalid hourly controller timeline')
  } else assert(inv.hourlyCalls===undefined,'unexpected hourly controller')
  const purge=inv.purge
  assert(purge && !purge.pending && purge.remaining===digest('[]') &&
    counter(purge.count) && purge.count<=12_000 && purge.count===counts.objectsDeleted &&
    counter(counts.objectsConfirmed??0) && counter(counts.objectsReconciled??0) &&
    purge.count===(counts.objectsConfirmed??0)+(counts.objectsReconciled??0) &&
    counter(purge.bytes) && purge.bytes===counts.objectBytes,'unverified object cleanup')
  const event=(stage:string)=>{
    const events=pilot.events.filter(e=>e.stage===stage)
    assert(events.length===1,'missing or duplicate '+stage)
    return events[0]
  }
  const ready=event('preview ready').details as {nameHash:string,revision:Record<string,string>}
  const revision=ready.revision
  assert(ready.nameHash===names.get('worker')!.nameHash && sha(revision.bundle) &&
    inv.events.some((e:string)=>e.endsWith(' bundle '+revision.bundle)) &&
    revision.dotdo===pilot.dotdo && revision.primitives===pilot.primitives &&
    [revision.dotdo,revision.primitives].every(hash=>/^[a-f0-9]{40}$/.test(hash)) &&
    [revision.driver,revision.sustained,revision.runner].every(sha),'endurance revision mismatch')
  const bounded=event('bounded window')
  const result=bounded.details as HostedReport, fixed=result.fixed, meters=result.meters
  if (result.exact) {
    assert(counter(meters.archiveLists) && counter(meters.archiveReads) &&
      meters.archiveReads+meters.archiveLists<=counts.beforeCleanup && meters.archiveReads<=2*plan.rolls &&
      inv.bytesRead===meters.archiveBytes,'archive controller counters')
    if (limits.offerSeconds===3600) assert(counts.peakRolls>0 && counts.peakRolls<=meters.archiveReads &&
      meters.archiveReads<=2*counts.peakRolls,'hourly roll counters')
  }
  assert(Date.parse(bounded.time)>=start && Date.parse(bounded.time)<=end &&
    ['verified teardown','rejected'].includes(pilot.events.at(-1)!.stage),'endurance event window')
  assert.deepEqual(result.revision,revision,'changed window revision')
  assert.deepEqual(result.http,pilot.stats,'changed HTTP counters')
  const {requests,mutations,bytes,queryReads}=pilot.stats
  guard(limits,{requests,mutations,bytes,queryReads},inv.expires,Date.parse(bounded.time))
  assert(result.id==='hosted-'+arm+'-'+limits.offerSeconds+'-'+began &&
    result.variant===arm && result.campaignId===pilot.campaignId && /^[a-z0-9-]{1,40}$/.test(pilot.campaignId) &&
    sha(result.sha256) && result.scored===false && result.workloadHash===digest(JSON.stringify(fixed)) &&
    fixed.format==='pipeline' && fixed.owners===1 && fixed.projectors===1 &&
    fixed.ownersHash===digest(JSON.stringify(['writer-0'])) && fixed.order==='strict' &&
    result.rate===limits.rate && fixed.intervalMs===limits.intervalMs &&
    result.seconds===limits.offerSeconds && fixed.offerSeconds===result.seconds &&
    fixed.maxOffered===limits.offerSeconds && fixed.maxCalls===limits.clientRequests &&
    fixed.maxArchiveBytes===limits.maxArchiveBytes && fixed.maxEvidenceBytes===limits.maxEvidenceBytes,
    'invalid endurance workload')
  assert(counter(result.offered) && result.offered<=fixed.maxOffered &&
    counter(result.evidenceBytes) && result.evidenceBytes<=fixed.maxEvidenceBytes &&
    counter(meters.calls) && meters.calls<=fixed.maxCalls && counter(meters.archiveBytes) &&
    meters.archiveBytes<=fixed.maxArchiveBytes && counter(result.verified) &&
    result.verified<=result.offered && counter(result.accepted) && result.accepted<=result.offered &&
    typeof result.pass==='boolean' && typeof result.exact==='boolean' &&
    (result.exact ? result.verified===result.accepted : result.verified===0) &&
    (!result.pass || (result.exact && result.verified===fixed.maxOffered &&
      result.backlogStable===true && !result.failures.length)),
    'invalid endurance counts')
  return {profile,result}
}

export interface Entry {
  sum:Record<string,number>
  dimensions?:{actionType:string,actionStatus:string}
}

// Retain every raw aggregate for review. No missing group contributes a zero.
// Full DO and queue totals require a row for each independent identity.
export function measured(rows:Record<string,Entry[]>,namespaces:number) {
  const value=(group:string,field:string)=>{
    const items=rows[group]
    if (!items?.length) return null
    assert(items.length===1,'duplicate aggregate')
    const v=items[0].sum[field]
    assert(Number.isFinite(v) && v>=0 && v<=Number.MAX_SAFE_INTEGER,'invalid aggregate')
    return v
  }
  const total=(groups:string[],field:string)=>{
    const all=groups.map(k=>value(k,field))
    return all.length && all.every((n):n is number=>n!==null)?all.reduce((a,n)=>a+n,0):null
  }
  const doTotal=(kind:string,key:string)=>total(Array.from({length:namespaces},(_,i)=>kind+i),key)
  const scale=(k:string,field:string,d:number)=>{
    const v=value(k,field)
    return v===null?null:v/d
  }
  const actions=new Set<string>()
  for (const row of rows.r2??[]) {
    const {actionType,actionStatus}=row.dimensions!
    const key=actionType+' '+actionStatus
    assert(!actions.has(key) && Number.isFinite(row.sum.requests) && row.sum.requests>=0,'duplicate or invalid R2 aggregate')
    actions.add(key)
  }
  const r2=(known:string[])=>{
    const matched=rows.r2?.filter(r=>r.dimensions?.actionStatus==='success' && known.includes(r.dimensions.actionType))
    return matched?.length?matched.reduce((s,r)=>s+r.sum.requests,0):null
  }
  const r2A=r2(['ListBuckets','PutBucket','ListObjects','PutObject','CopyObject','CompleteMultipartUpload',
    'CreateMultipartUpload','LifecycleStorageTierTransition','ListMultipartUploads','UploadPart','UploadPartCopy',
    'ListParts','PutBucketEncryption','PutBucketCors','PutBucketLifecycleConfiguration'])
  const r2B=r2(['HeadBucket','HeadObject','GetObject','UsageSummary','GetBucketEncryption','GetBucketLocation',
    'GetBucketCors','GetBucketLifecycleConfiguration'])
  return {r2A,r2B,workerRequests:value('worker','requests'),workerCpuMs:scale('worker','cpuTimeUs',1000),
    doRequests:doTotal('calls','requests'),doGBSeconds:doTotal('usage','duration'),
    sqlReads:doTotal('usage','rowsRead'),sqlWrites:doTotal('usage','rowsWritten'),
    queueOps:total(['queue','dlq'],'billableOperations'),
    transformGB:scale('stream','bytesIn',1e9)||null,jsonSinkGB:scale('sink','uncompressedBytesWritten',1e9)||null,
    sqlGBMonths:null,r2GBMonths:null}
}

export function confirmMeasurements(input:Record<string,unknown>,sidecar:Record<string,unknown>) {
  const pilot=input as Archive,report=sidecar as Measurements
  assert(report?.profile==='endurance' && report.started===pilot.started &&
    report.inventorySHA256===pilot.inventory.inventorySHA256 &&
    report.pilotSHA256===pilot.inventory.pilotSHA256,'unmatched measurement receipt')
  const start=Date.parse(pilot.inventory.started), end=Date.parse(pilot.inventory.verified)
  const since=Math.floor(start/60_000)*60_000-60_000
  const until=Math.ceil(end/60_000)*60_000+120_000
  assert(Date.parse(report.since)===since && Date.parse(report.until)===until &&
    Date.parse(report.readAt)>=end+900_000 && Date.parse(report.readAt)-start<86400_000,
    'unsettled or mismatched measurement interval')
  assert(counter(report.requests) && report.requests>0 && report.requests<=16 &&
    Object.keys(report.queries).length===report.requests && report.diagnostics,'invalid query count')
  const permitted=['worker','r2','queue','dlq','stream','sink','calls0','calls1','calls2','usage0','usage1','usage2']
  for (const [key,query] of Object.entries(report.queries)) {
    assert(sha(query.querySHA256) && (query.responseSHA256===undefined || sha(query.responseSHA256)))
    if (!permitted.includes(key)) {
      assert(['workerGrouped','workerWide','usageWide','callsWide'].includes(key),'unrecognized probe')
      continue
    }
    assert(query.since===report.since && query.until===report.until,'wrong primary measurement interval')
  }
  for (const [key,items] of Object.entries(report.rows)) {
    assert(permitted.includes(key) && report.queries[key]?.responseSHA256 && !report.failures[key] &&
      Array.isArray(items) && items.length<=(key==='r2'?499:1),'unverified measurement group')
  }
  const usage=measured(report.rows,3)
  assert.deepEqual(report.usage,usage,'unsupported usage')
  assert.deepEqual(report.unknown,Object.entries(usage).filter(([,v])=>v===null).map(([k])=>k),
    'unreported measurement gaps')
}
