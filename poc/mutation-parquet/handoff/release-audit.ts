// Recompute custody, cleanup and spend counters offline. A green cleanup
// receipt must remain distinct from a successful workload and from a score.
import {readFileSync,readdirSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {join} from 'node:path'
import assert from 'node:assert/strict'

const hash=(data:string|Buffer)=>createHash('sha256').update(data).digest('hex')
const count=(n:number)=>{assert(Number.isSafeInteger(n)&&n>=0);return n}
const hex=(s:string)=>typeof s==='string' && /^[0-9a-f]{64}$/.test(s)
const status=(value:boolean):'passed'|'rejected'=>value?'passed':'rejected'
const root=join(import.meta.dirname,'evidence')
const names=readdirSync(root).filter(s=>s.endsWith('.json') && !s.startsWith('release-audit')).sort()
const checksums=new Map(names.map(name=>[name,hash(readFileSync(join(root,name)))]))
const load=(name:string)=>{
  const raw=readFileSync(join(root,name))
  assert.equal(hash(raw),checksums.get(name))
  return JSON.parse(raw.toString('utf8'))
}
const pilots=new Map<string,{inventory:string,started:string,verified:string}>()
const totals={clientRequests:0,mutationAttempts:0,controllerRequests:0,objectDeletes:0,objectBytes:0,
  graphQLRequests:0,independentBucketChecks:0,independentS3Requests:0}
const counts:Record<string,{passed:number,rejected:number}>={}
let micro=0
const settled=[]
const observed=new Set<string>()
const hosted=new Map<string,ReturnType<typeof load>>()
for(const name of names.filter(s=>s.startsWith('window-'))) {
  const window=load(name)
  if(window.transport!=='pipeline')continue
  assert(!hosted.has(window.id),'repeated hosted window')
  hosted.set(window.id,window)
}
function checkWindow(p:ReturnType<typeof load>,result:ReturnType<typeof load>) {
  const window=hosted.get(result.id)
  assert(window && !observed.has(result.id),'missing or repeated independent evidence')
  observed.add(result.id)
  const proof=window.independent
  assert.equal(window.campaignId,p.campaignId)
  assert.equal(window.variant,result.variant)
  assert.equal(proof.workloadHash,result.workloadHash)
  assert.equal(proof.bundleSha256,result.revision.bundle)
  assert.equal(proof.driverSha256,result.revision.driver)
  assert.equal(proof.sustainedSha256,result.revision.sustained)
  assert.equal(proof.runnerSha256,result.revision.runner)
  assert.equal(proof.stallWitnessSha256,result.revision.stallWitness)
  assert.equal(proof.maxDispatchQueueMs,result.maxDispatchQueueMs)
  assert.equal(proof.evidenceSha256,result.sha256)
  assert.equal(proof.evidenceBytes,result.evidenceBytes)
  assert.equal(proof.offered,result.offered)
  assert.equal(proof.accepted,result.accepted)
  assert.equal(proof.verified,result.verified)
  assert.equal(proof.exact,result.exact)
  assert.equal(proof.pass,result.pass)
  const events=p.events.filter((e:{stage:string})=>e.stage==='owner frontiers')
  assert(events.length<=1)
  const audit=events[0]?.details
  if(!audit) {
    // H1 and H3 predate the independent managed watermark witness.
    assert(!proof.pass,'no hosted admission without an independent owner witness')
    return false
  }
  assert(audit.schema===1 && !audit.scored && hex(audit.frontiersSha256) &&
    audit.resultSha256===proof.resultSha256 && audit.evidenceSha256===proof.evidenceSha256 &&
    audit.requests===p.stats.requests && audit.bytes===p.stats.bytes && audit.benchmarkPass===proof.pass)
  if (result.revision.cadence!==undefined) {
    const {cadence,cadenceSha256,runner,frontiers,bundle,wire,checker}=result.revision
    assert(cadence==='every-eligible-v1' && [runner,frontiers,bundle,wire,checker].every(hex))
    assert.equal(cadenceSha256,hash(JSON.stringify([cadence,runner,frontiers,bundle,wire,checker])))
    assert.equal(proof.cadenceSha256,cadenceSha256)
    const events=p.events.filter((e:{stage:string})=>e.stage==='transport observations')
    assert.equal(events.length,1)
    const {statuses,timeouts,terminalGets,initialGets}=events[0].details
    if (proof.exact) {
      assert.equal(Object.keys(timeouts).length,0)
      const groups=Object.entries(statuses) as [string,number][]
      assert.equal(groups.reduce((n,[,v])=>n+count(v),0),p.stats.requests)
      assert.equal(count(terminalGets)+count(initialGets),result.meters.archiveReads)
      if (audit.pass) {
        assert.equal(audit.cadenceSha256,cadenceSha256)
        assert.equal(audit.polls.managedPolls,p.stats.managedPolls)
        assert.equal(audit.polls.polls,result.meters.polls)
        assert.equal(audit.polls.attempts,groups.reduce((n,[k,v])=>n+(/^(advance|sync)-\d{3}$/.test(k)?v:0),0))
      }
    }
  }
  const pass=!!(proof.pass && audit.pass && !audit.failedSamples && audit.samples>0)
  if(p.events.at(-1).stage==='verified teardown')assert.equal(p.events.at(-1).details.passed,pass)
  return pass
}
function verifyRollback(p:ReturnType<typeof load>) {
  assert.equal(p.rollbackSchema,1)
  let offset=-1
  const stage=(name:string)=>{
    const items=p.events.filter((e:{stage:string})=>e.stage===name)
    assert.equal(items.length,1,name)
    const index=p.events.indexOf(items[0])
    assert(index>offset,'out-of-order switch evidence')
    offset=index
    return items[0].details
  }
  stage('owner restarted after discarded response')
  stage('operator receipt and history exported before retry')
  stage('lost response and rollback verified')
  const old=stage('two readers and DB snapshot at audited cut')
  stage('absent final interval detected without a later write')
  stage('history replay reached sink and published')
  const first=stage('previous cut checked before rollback')
  const live=stage('owner balance and sink checked with rollback active')
  const switchCheck=stage('replacement cut checked with rollback active')
  const rollback=stage('rollback, continuing writes and restoration verified')
  const last=stage('independent sink and shadow parity')
  assert.equal(rollback.schema,1)
  assert.equal(live.remaining,0)
  assert.equal(live.unique,8)
  assert(hex(live.filesSHA256) && live.historySHA256===hash(JSON.stringify(last.history)))
  assert(last.proof.complete && !last.proof.missing.length && last.proof.duplicates>0 &&
    last.proof.unique===live.unique && last.shadow.queries===15 && last.shadow.owners===4)
  assert.deepEqual(rollback.before,first)
  assert.deepEqual(rollback.active,first)
  assert.deepEqual(rollback.active,switchCheck.active)
  assert.deepEqual(rollback.candidate,switchCheck.candidate)
  assert.deepEqual(rollback.restored,rollback.candidate)
  assert.deepEqual(first.commits,[old.pins[0].commit])
  assert.notDeepEqual(first.commits,rollback.candidate.commits)
  for(const proof of [first,rollback.candidate]) {
    assert(proof.queries===8 && proof.owners===2 && proof.commits.length===1 && hex(proof.commits[0]))
  }
  for(const [action,digest] of [['unlink',switchCheck.tailDigest],['delete',switchCheck.deletionDigest]])
    assert(hex(digest) && last.history.some((row:{act:string,digest:string})=>row.act===action && row.digest===digest))
  stage('verified teardown')
}
for (const file of names.filter(s=>s.startsWith('pilot-'))) {
  const id=/^pilot-(\d{13})\.json$/.exec(file)![1]
  const p=load(file),i=p.inventory
  const {started}=p
  assert(Math.abs(Date.parse(started)-Number(id))<100 && i.account==='Semantics.dev')
  assert(hex(i.inventorySHA256)&&hex(i.pilotSHA256)&&Date.parse(started)<=Date.parse(i.verified))
  assert(![...pilots.values()].some(prior=>prior.inventory===i.inventorySHA256))
  assert(i.created.length && Object.values(i.cleanup).every(v=>v===true) &&
    i.created.every(({kind}:{kind:string})=>i.cleanup[kind]===true) &&
    i.events.some((event:string)=>event.endsWith(' cleanup verified')),file)
  const stages=p.events.map((e:{stage:string})=>e.stage)
  const last=stages.at(-1)
  assert(['rejected','verified teardown'].includes(last))
  const scenario=p.scenario??'acceptance'
  const screen=p.events.find((e:{stage:string})=>['bounded screen','bounded window'].includes(e.stage))?.details
  const result=screen?.result??screen
  const evidence=!scenario.startsWith('endurance-') || (result ? checkWindow(p,result) : last==='rejected')
  const ok=evidence && last==='verified teardown' && (scenario==='acceptance'
    ? stages.includes('independent sink and shadow parity') && stages.includes('rollback, continuing writes and restoration verified')
    : scenario==='branches'?stages.includes('branch history and pinned graph verified'):result?.pass===true && result.exact===true)
  if(ok && scenario==='acceptance' && p.rollbackSchema!==undefined) verifyRollback(p)
  const group=counts[scenario]??={passed:0,rejected:0}
  group[status(ok)]++
  const price=p.estimatedUSD??(id==='1797521637566' ? 0.38873 : NaN)
  assert(price>0 && price<1)
  micro+=Math.round(price*1e6)
  totals.clientRequests+=count(p.stats.requests)
  totals.mutationAttempts+=count(p.stats.mutations)
  totals.controllerRequests+=count(i.controlRequests)
  totals.objectDeletes+=count(i.counts.objectsDeleted)
  totals.objectBytes+=count(i.counts.objectBytes)
  pilots.set(id,{started,inventory:i.inventorySHA256,verified:i.verified})
  settled.push({id,scenario,status:status(ok),verifiedTeardown:i.verified,sha256:checksums.get(file)})
}
assert.equal(hosted.size,observed.size)
for (const file of names.filter(s=>s.startsWith('overlap-'))) {
  const o=load(file),name='window-'+o.label+'.json',w=load(name)
  assert(o.windowSha256===checksums.get(name) && o.evidenceSha256===w.independent.evidenceSha256 &&
    o.resultSha256===w.independent.resultSha256 && o.workerSha256===w.independent.bundleSha256 &&
    o.independentPass===w.independent.pass && !o.scored && o.measurement.overlap)
}
for (const file of names.filter(s=>s.startsWith('usage-'))) {
  const id=/^usage-(\d{13})-\d{13}\.json$/.exec(file)![1]
  const p=pilots.get(id)!,m=load(file)
  assert.equal(m.started,p.started)
  assert.equal(m.inventorySHA256,p.inventory)
  assert.equal(m.receiptSHA256,checksums.get('pilot-'+id+'.json'))
  assert(Date.parse(m.readAt)-Date.parse(p.verified)>=900000 && m.eligible===false && m.priceEstimate.scoreEligible===false)
  totals.graphQLRequests+=count(m.requests)
}
for (const file of names.filter(s=>s.startsWith('multipart-'))) {
  const m=load(file)
  assert(pilots.has(m.pilot) && m.records.at(-1).remaining===0)
  for(const key of ['control','s3'])assert.equal(m[key],m.records.reduce((n:number,r:Record<string,number>)=>n+count(r[key]),0))
  totals.independentBucketChecks+=count(m.control)
  totals.independentS3Requests+=count(m.s3)
}
const analytics=names.filter(s=>s.startsWith('analytics-')).map(file=>{
  const p=load(file)
  assert(p.verifiedCleanup && Object.values(p.cleanup).every(v=>v===true))
  return {file,verifiedTeardown:p.verifiedCleanup,controller:count(p.requests),sends:count(p.senderRequests),sqlAttempts:count(p.samples.length),
    sqlSuccessful:p.samples.filter((s:{status:number,code:unknown})=>s.status===200&&s.code==null).length,
    objects:count(p.objectCount),bytes:count(p.objectBytes),sqlAndDeliveryUSD:p.estimatedSqlAndPipelineUSD}
})
const windows=names.filter(s=>s.startsWith('window-')).map(file=>{
  const w=load(file),a=w.independent
  assert(a.scored===false && w.capacity===null && w.allInUSD===null)
  if(a.pass) assert(a.exact && a.verified===a.planned && a.backlogStable && a.resumedUnderLoad)
  if(w.transport==='pipeline') assert(pilots.has(w.id.split('-').at(-1)))
  return {file,pass:a.pass,exact:a.exact,verified:count(a.verified),seconds:a.seconds,
    p99Ms:a.p99Ms??null,pendingMs:a.oldestPendingMs??null,failures:a.failures}
})
const summary={account:'Semantics.dev',evidenceFiles:names.length,evidenceRoot:hash(JSON.stringify([...checksums])),
  servingPilots:pilots.size,servingWorkloads:counts,observations:totals,servingEnvelopeUSD:micro/1e6,
  firstPilotEstimate:'Retrospective from the same acceptance profile',analytics,windows,
  scope:'Only archived trials. Excludes operator authentication, standalone inventories, local resources, private observer cost and unmetered activity. Envelope uses marginal pricing assumptions and excludes account-wide rounding. A cleanup pass confirms the recorded trial only.',
  invoiceUSD:null,allInUSD:null,certified10x:false}
assert(process.argv.length===2 || process.argv.length===3 && process.argv[2]==='--full')
console.log(JSON.stringify(process.argv[2]?{...summary,settled}:summary,null,2))
