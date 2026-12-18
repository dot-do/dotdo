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
const settled:{id:string,scenario:string,status:ReturnType<typeof status>,verifiedTeardown:string,sha256:string}[]=[]
const observed=new Set<string>()
const hosted=new Map<string,ReturnType<typeof load>>()
for(const name of names.filter(s=>s.startsWith('window-'))) {
  const window=load(name)
  if(window.transport!=='pipeline')continue
  assert(!hosted.has(window.id),'repeated hosted window')
  hosted.set(window.id,window)
}
// Before the strict offer-count fix, a terminal network failure could
// leave exact=true on the accepted prefix. A rejected, hash-bound prefix
// report cannot contribute a window or prove interruption under load.
const aborted=new Map<string,ReturnType<typeof load>>()
for(const name of names.filter(n=>n.startsWith('aborted-'))) {
  const a=load(name)
  assert(a.schema===1 && a.status==='aborted' && !a.pass && a.admitted===0 && !a.scored)
  assert(!aborted.has(a.pilotSHA256))
  aborted.set(a.pilotSHA256,a)
}
const rejected=new Set<string>()
function rejectedPrefix(p:ReturnType<typeof load>,r:ReturnType<typeof load>) {
  const a=aborted.get(p.inventory.pilotSHA256)
  assert(a && !rejected.has(r.id) && !hosted.has(r.id))
  assert(r.exact && !r.pass && !r.scored && r.offered===r.accepted+1 && r.offered<r.planned)
  assert(a.prefixVerified===r.verified && r.verified===r.accepted && a.failedIndex===r.accepted)
  assert(r.committed===r.accepted && r.finalPending===0 && !r.recoveredUnderLoad)
  assert(r.failures.some((f:{stage:string})=>f.stage==='mutation'))
  const owner=p.events.find((e:{stage:string})=>e.stage==='owner frontiers').details
  assert(!owner.pass && !owner.benchmarkPass && owner.covered===r.accepted)
  assert(a.evidenceSha256===r.sha256 && owner.evidenceSha256===r.sha256 && owner.resultSha256===a.resultSha256)
  assert(p.inventory.pilotSHA256===a.pilotSHA256 && p.events.at(-1).details.passed===false)
  assert(owner.frontiersSha256===a.frontiersSha256 && a.workloadHash===r.workloadHash)
  assert(a.planned===r.planned && a.offered===r.offered && a.accepted===r.accepted &&
    a.attempts===p.stats.mutations && a.httpAttempts===p.stats.requests && a.unanswered===1 &&
    a.mutationResponses+1===a.attempts && a.replay.matchingCommit && a.replay.positions===a.accepted &&
    a.cuts===r.cuts && a.proofs===r.cuts*6 && a.sink.records===a.accepted+a.sink.duplicates)
  rejected.add(r.id)
  return false
}
const controlPlanes=new Map<string,string>()
function checkWindow(p:ReturnType<typeof load>,result:ReturnType<typeof load>) {
  if(aborted.has(p.inventory.pilotSHA256))return rejectedPrefix(p,result)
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
  const parts=['controller','access','sessionProcess','sessionHelper'].map(k=>result.revision[k])
  if(window.controllerSHA256!==undefined || parts.some(Boolean)) {
    assert(parts.every(hex) && window.controllerSHA256===hash(JSON.stringify(parts)))
    const ready=p.events.find((e:{stage:string})=>e.stage==='preview ready')
    assert.deepEqual(result.revision,ready.details.revision)
    const binding=hash(JSON.stringify([window.controllerSHA256,proof.bundleSha256,proof.driverSha256,
      proof.sustainedSha256,proof.runnerSha256,proof.cadenceSha256,proof.stallWitnessSha256,proof.workloadHash]))
    const key=window.campaignId
    assert(!controlPlanes.has(key) || controlPlanes.get(key)===binding,'different controller or workload within campaign')
    controlPlanes.set(key,binding)
  }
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
      const unanswered=events[0].details.noReply??{}
      // Only a keyed synthetic mutation can be replayed after no headers.
      // The individual request remains chargeable even without an HTTP status.
      assert(Object.keys(unanswered).every(k=>k==='mutate-socket'))
      const sockets=count(unanswered['mutate-socket']??0)
      assert(sockets<=p.stats.mutationRetries && sockets<=p.stats.transportErrors)
      assert.equal(groups.reduce((n,[,v])=>n+count(v),0)+sockets,p.stats.requests)
      assert.equal(groups.reduce((n,[k,v])=>n+(/^mutate-\d{3}$/.test(k)?v:0),0)+sockets,p.stats.mutations)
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
  if(p.managedSchema || p.serving) {
    assert.equal(p.managedSchema,1)
    const confirmed=(name:string,unique:number)=>{
      const {pin,proof,owners,polls,elapsedMs,absent}=stage(name)
      assert(proof.complete && proof.unique===unique && proof.missing.length===0 && proof.files.length>0)
      assert(pin.heads.length===2 && owners.length===2 && hex(pin.commit) && count(polls)>0 && polls<=18 && elapsedMs>=0)
      assert.deepEqual(pin.heads.map((h:{owner:string})=>h.owner).sort(),['east','west'])
      for(const h of pin.heads) {
        const owner=owners.find((o:{committed:{owner:string}})=>o.committed.owner===h.owner)
        assert(owner && owner.pending===0 && owner.receipts===Number(h.seq))
        for(const key of ['committed','delivered','audited','published'])assert.deepEqual(owner[key],h)
      }
      return {pin,proof,absent}
    }
    const baseline=confirmed('initial managed cut confirmed',6)
    const before=stage('two readers and DB snapshot at audited cut')
    assert.deepEqual(baseline.pin,before.pins[0])
    const missing=stage('absent final interval detected without a later write')
    const {gap,absent}=missing
    assert(!missing.complete && missing.unique===6 && gap.pending===1)
    assert.deepEqual(gap.delivered,gap.committed)
    assert.deepEqual(gap.audited,gap.published)
    assert(baseline.pin.heads.some((h:{owner:string})=>h.owner===gap.audited.owner))
    assert.deepEqual(baseline.pin.heads.find((h:{owner:string})=>h.owner===gap.audited.owner),gap.audited)
    assert.deepEqual(gap.committed,{...gap.audited,seq:String(BigInt(gap.audited.seq)+1n),digest:gap.committed.digest})
    assert.deepEqual(missing.missing,[{head:gap.committed,from:gap.committed.seq,to:gap.committed.seq}])
    const repaired=confirmed('managed copy confirmed while original withheld',7)
    const shown=stage('history replay reached sink and published')
    assert.deepEqual(repaired.pin,shown.pins[0])
    assert(repaired.absent===absent && absent && repaired.proof.files.every((f:{key:string})=>f.key!==absent))
    assert(repaired.proof.files.some((f:{key:string})=>!missing.files.some((g:{key:string})=>g.key===f.key)))
    const stamp=(stage:string)=>p.events.find((e:{stage:string})=>e.stage===stage).time
    const restored=p.inventory.events.filter((e:string)=>e.endsWith(' restored '+absent))
    assert(restored.length===1 && restored[0].split(' ')[0]>=stamp('history replay reached sink and published'))
    assert(restored[0].split(' ')[0]<=stamp('previous cut checked before rollback'))
    stage('previous cut checked before rollback')
    const advanced=confirmed('managed deletion confirmed before clearing rollback',8)
    const quarantine=p.inventory.events.filter((e:string)=>e.includes(' quarantine '+absent+' '))
    assert.equal(quarantine.length,1)
    const [removed,,,original]=quarantine[0].split(' ')
    assert(hex(original) && removed<=stamp('absent final interval detected without a later write'))
    const replayFiles=repaired.proof.files.filter((f:{key:string})=>!missing.files.some((g:{key:string})=>g.key===f.key))
    const later=advanced.proof.files.find((f:{key:string})=>f.key===absent)
    assert(later && later.sha256===original)
    for(const f of repaired.proof.files)assert(advanced.proof.files.some((g:{key:string,sha256:string})=>
      g.key===f.key && g.sha256===f.sha256))
    // P20 specifically replayed one compressed row under a distinct key.
    // Other valid rolls may have different batches or compression.
    if(p.started==='2026-12-17T23:42:27.083Z') {
      assert.equal(replayFiles.length,1)
      assert(replayFiles[0].rows===1 && replayFiles[0].sha256===original && advanced.proof.duplicates>0)
    }
    for(const f of baseline.proof.files)assert(repaired.proof.files.some((g:{key:string,sha256:string})=>
      g.key===f.key && g.sha256===f.sha256))
    const final=p.events.find((e:{stage:string})=>e.stage==='independent sink and shadow parity').details
    assert.deepEqual(final.pins[0].heads,advanced.pin.heads)
    for(const f of advanced.proof.files)assert(final.proof.files.some((g:{key:string,sha256:string})=>
      g.key===f.key && g.sha256===f.sha256))
    const details=stage('owner balance and sink checked with rollback active')
    const decision=stage('replacement cut checked with rollback active')
    assert(details.filesSHA256===hash(JSON.stringify(advanced.proof.files)))
    assert(decision.tailDigest===gap.committed.digest && advanced.pin.commit===decision.candidate.commits[0])
    for(const h of baseline.pin.heads) {
      const after=repaired.pin.heads.find((a:{owner:string})=>a.owner===h.owner)
      const deleted=advanced.pin.heads.find((a:{owner:string})=>a.owner===h.owner)
      assert.deepEqual(after,h.owner===gap.committed.owner?gap.committed:h)
      assert.deepEqual(deleted,h.owner===gap.committed.owner?after:
        {...after,seq:String(BigInt(after.seq)+1n),digest:decision.deletionDigest})
    }
    offset=-1
  }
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
  if(p.serving!==undefined) {
    assert(['acceptance','branches'].includes(scenario))
    assert.deepEqual(p.serving,{projectors:1,intake:'checkpoint',transport:'journal',shards:1,parallelReads:4,overlap:true})
    if(ok) {
      const admitted=load('window-h19.json')
      assert(p.primitives===admitted.primitives && i.events.some((e:string)=>e.endsWith(' verified 3 private SQLite namespaces')) &&
        i.events.some((e:string)=>e.endsWith(' bundle '+admitted.independent.bundleSha256)))
      if(scenario==='acceptance')assert.equal(p.rollbackSchema,1)
      else {
        const latest=p.events.at(-2),prior=p.events.at(-3)
        assert.equal(latest.stage,'branch history and pinned graph verified')
        assert.equal(prior.stage,'generation retry verified')
        const {proof,shadows,restored,retry}=latest.details
        assert(proof.complete && proof.unique===16 && !proof.missing.length && proof.files.length>0)
        assert.deepEqual(shadows.map((s:{queries:number})=>s.queries),[6,6,13,13,6,13,6,6,13])
        for(const s of shadows)assert(s.commits.length===1 && hex(s.commits[0]) && s.owners===2)
        assert.deepEqual(restored,prior.details.restored)
        assert.deepEqual(retry,prior.details.retry)
      }
    }
  }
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
  settled.push({id,scenario,status:status(ok),verifiedTeardown:i.verified,sha256:checksums.get(file)!})
}
assert.equal(hosted.size,observed.size)
assert.equal(aborted.size,rejected.size)
for (const file of names.filter(s=>s.startsWith('overlap-'))) {
  const o=load(file),name='window-'+o.label+'.json',w=load(name)
  assert.equal(file,'overlap-'+o.label+'.json')
  assert.equal(o.id,w.id)
  for(const metric of ['commitToQuery','dispatchToQuery','pending'])
    assert.deepEqual(o.measurement[metric],w.independent.timings[metric])
  assert(o.windowSha256===checksums.get(name) && o.evidenceSha256===w.independent.evidenceSha256 &&
    o.resultSha256===w.independent.resultSha256 && o.workerSha256===w.independent.bundleSha256 &&
    o.independentPass===w.independent.pass && !o.scored && o.measurement.overlap)
}
// A live sample may overlap a later billing window. Check provenance and
// count the observation request, without pricing it as full-run coverage.
const live=names.filter(s=>s.startsWith('live-')).map(file=>{
  const id=/^live-(\d{13})\.json$/.exec(file)![1]
  const m=load(file),name='pilot-'+id+'.json',p=load(name)
  assert(pilots.has(id) && m.schema===1 && m.partial===true && m.scoreEligible===false &&
    m.requests===1 && m.started===p.started && m.receiptSHA256===checksums.get(name))
  assert(p.limits.offerSeconds===3600 && p.inventory.created.find((r:{kind:string})=>r.kind==='worker').nameHash===m.worker)
  assert([m.worker,m.rawSHA256,m.claimSHA256,m.querySHA256,m.responseSHA256,m.dispatchInventorySHA256].every(hex))
  const ready=p.events.find((e:{stage:string})=>e.stage==='preview ready')
  const times=[p.started,ready.time,m.since,m.until,m.claimedAt,m.sent,m.readAt,p.inventory.verified]
  assert(times.every((s,i)=>new Date(s).toISOString()===s && (i===0 || times[i-1]<=s)))
  assert(m.since<m.until && m.until<m.claimedAt && Date.parse(m.sent)<Date.parse(ready.time)+3600000)
  if(m.status==='observed') {
    assert.deepEqual(Object.keys(m.sums).sort(),['cpuTimeUs','errors','requests'])
    assert(Object.values(m.sums).every(n=>typeof n==='number' && Number.isFinite(n) && n>=0 && n<=Number.MAX_SAFE_INTEGER))
    assert(m.sums.requests>0 && m.sums.errors<=m.sums.requests)
  } else assert(m.status==='no-data' && m.sums===null)
  totals.graphQLRequests+=count(m.requests)
  return {file,status:m.status,partial:true,scoreEligible:false}
})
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
// Local admissions have no hosted bill. A complete topology grid requires
// both arms and all five operations at every owner. Keep early short and
// interrupted grids visible without crediting their missing phases.
const seenRuns=new Set<string>()
const topology=names.filter(s=>s.startsWith('matrix-')).map(file=>{
  const {plan,runs}=load(file)
  assert(plan.scored===false && [6,20].includes(plan.seconds) && plan.rate===50)
  const legacy=file==='matrix-1797522798352.json'
  if(!legacy)assert(hex(plan.frozen))
  const expected=plan.rate*plan.seconds
  const cells=new Map<string,{hash:string,arms:Set<string>}>()
  let covered=0,passed=0,verified=0
  for(const r of runs) {
    const {owners:o,projectors:p,latency,coverage:c}=r
    const [arm]=r.id.split('-')
    assert(!seenRuns.has(r.id) && hex(r.digest) && hex(r.hash) && hex(r.revision.bundle) && (legacy || r.revision.bundle===plan.frozen))
    seenRuns.add(r.id)
    assert(['checkpoint','control'].includes(arm) && [1,10,100].includes(o) && [1,4,16].includes(p))
    assert(r.id.startsWith([arm,o,p,50,''].join('-')))
    const key=o+'-'+p
    const cell=cells.get(key)??{hash:r.hash,arms:new Set<string>()}
    assert(!cell.arms.has(arm) && cell.hash===r.hash)
    cell.arms.add(arm)
    cells.set(key,cell)
    verified+=count(r.verified)
    if(r.pass) {
      assert(r.exact && r.verified===expected && !r.failures.length)
      passed++
    }
    if(plan.seconds!==20 || !c?.complete)continue
    assert(r.exact && r.verified===expected && r.offered===expected && r.lanes===p)
    assert(c.slots===Math.max(4,2*o) && latency.n===expected && latency.p99===r.p99 && r.compactions>=2)
    assert(latency.p50<=latency.p95 && latency.p95<=latency.p99 && latency.p99<=latency.max)
    assert.deepEqual(Object.keys(c.phasesByOwner).sort(),['create','delete','relink','unlink','update'])
    for(const phase of Object.values(c.phasesByOwner))
      assert.deepEqual(phase,{positions:200,min:200/o,max:200/o})
    for(const stage of ['accepted','committed','sinkVerified','queryable','verified'])
      assert(r.rates[stage]>0 && r.rates[stage]===r.rates.verified && r.rates[stage]<=plan.rate)
    covered++
  }
  return {file,trials:runs.length,matched:legacy?0:[...cells.values()].filter(c=>c.arms.size===2).length,
    passed,verified,completeCoverage:covered===18,scored:false}
})
// Require H19's verified one-owner admission, including the matching
// short pair, the independent owner witness and the original grant clock.
const approvedHour=load('window-h19.json')
const hourPilot=load('pilot-1797545228064.json')
const hour=approvedHour.independent
assert(controlPlanes.has('hosted-hour-4') && controlPlanes.has('hosted-pair-9'))
// The workload digest contains duration, reserve and limits. It must match
// across the short pair and differ across durations.
for(const file of ['window-h17.json','window-h18.json']) {
  const short=load(file)
  assert(short.controllerSHA256===approvedHour.controllerSHA256 && short.independent.seconds===120 &&
    short.independent.workloadHash!==hour.workloadHash)
  for(const k of ['runnerSha256','cadenceSha256','stallWitnessSha256','bundleSha256','driverSha256','sustainedSha256'])
    assert(hex(hour[k]) && short.independent[k]===hour[k])
}
assert(hex(approvedHour.controllerSHA256) && hour.seconds===3600 && hour.pass && hour.exact &&
  hour.verified===3600 && hour.attempts===3960 && hour.replay.positions===3600 && hour.replay.matchingCommit &&
  hour.maintenance>=2 && hour.recoveryMs>0 && hour.resumedUnderLoad && hour.postFaultRows>0 &&
  hour.tail===0 && hour.proofs===hour.cuts*6 && hour.p99Ms<=45000 && hour.oldestPendingMs<=90000 &&
  hour.elapsedMs>=3899995 && hour.warmupMs+hour.offerMs+hour.drainMs+hour.verificationMs<=3900000 && hour.maxDispatchQueueMs<=250)
const front=hourPilot.events.find((e:{stage:string})=>e.stage==='owner frontiers').details
assert(front.pass && front.samples===hour.cuts+1 && front.maxPendingAgeMs<=90000 &&
  front.latePending-front.earlyPending<=15 && hourPilot.events.at(-1).details.passed===true)
assert.deepEqual(hour.timings.commitToQuery,hourPilot.events.find((e:{stage:string})=>e.stage==='bounded window').details.timings.commitToQuery)

// Host-side inventory is invisible in the deployment bundle. Require a
// per-arm physical scan record even when both arms use receipt publication.
type ArchivePlan={archiveMode?:string,archiveHandles:number,rate:number,seconds:number,frozen:Record<string,string>}
type ArchiveRun={
  id:string,candidate:boolean,pass:boolean,variant:string,childSignal:string|null,childStatus:number|null
  archiveInventory?:import('../../../packages/runtime/src/archive-stats.ts').ArchiveStats & {
    mode:string,bindingSha256:string,elapsedMs:{n:number,p50:number,p95:number,p99:number,max:number}
  }
}
function checkArchive(plan:ArchivePlan,r:ArchiveRun) {
  const mode=plan.archiveMode
  if(!mode) {
    assert(!r.archiveInventory && !r.id.includes('-lanes'))
    return
  }
  const lanes=r.candidate?(mode==='lanes4'?4:2):1,i=r.archiveInventory
  assert(i,'missing inventory for archive run')
  const variant=(lanes>1||mode==='lanes-only'?'checkpoint-one-session-receipt-journal-overlap':'checkpoint')+'-lanes'+lanes
  assert(['lanes','lanes-only','lanes4'].includes(mode) && plan.archiveHandles===8192 && i.mode===mode &&
    i.lanes===lanes && i.handles===8192 && r.variant===variant && r.childSignal===null && r.childStatus===(r.pass?0:1) &&
    r.id.startsWith([variant,1,1,plan.rate,plan.seconds,''].join('-')) && hex(i.bindingSha256))
  const n=count(i.completed)
  assert(n>0 && n===i.attempts && n===i.hashBarriers && n===i.statBarriers && n===i.elapsedMs.n &&
    i.parallelCompleted===(lanes>1?n:0) && i.inlineCompleted===(lanes===1?n:0) &&
    [i.failures,i.cancelled,i.rejected,i.timeouts,i.incomplete].every(x=>x===0) &&
    i.peakQueue===1 && count(i.peakReserved)<=8192 && count(i.peakRssBytes)>0 &&
    (lanes>1 ? i.peakReserved===8192 && i.poolStarts===1+count(i.poolRestarts) : !i.poolStarts && !i.poolRestarts))
  const {p50,p95,p99,max}=i.elapsedMs
  assert(0<=p50 && p50<=p95 && p95<=p99 && p99<=max && max<25000 && i.perLane.length===lanes)
  for(const k of ['files','bytes'] as const)assert.equal(i[k],i.perLane.reduce((a,b)=>a+count(b[k]),0))
  for(const k of ['archive','archiveLane','archivePool','archiveStats','service','local','profile'])assert(hex(plan.frozen[k]))
}
const paired=names.filter(s=>s.startsWith('receipt-')).map(file=>{
  const {plan,runs}=load(file)
  assert(plan.campaign+'.json'===file && !plan.scored && hex(plan.frozen.worker) &&
    runs.length===2*plan.pairs && [30,120,3600].includes(plan.seconds))
  const expected=plan.rate*plan.seconds
  assert(plan.pairs===(plan.seconds===30?3:1) && (plan.candidateFirst===undefined ||
    (plan.candidateFirst===true && plan.archiveMode==='lanes4' && plan.pairs===1)))
  for(const [i,r] of runs.entries()) {
    assert(!seenRuns.has(r.id) && hex(r.dbSha256) && hex(r.resultSha256))
    seenRuns.add(r.id)
    assert(r.pair===1+Math.floor(i/2) && r.candidate===(plan.candidateFirst?i===0:i%4===1 || i%4===2) &&
      r.workload===runs[0].workload && hex(r.workload))
    assert(r.verified===expected && r.accepted===expected && r.attempts===expected+Math.ceil(expected/10))
    if(plan.archiveMode) {
      const start=Number(r.id.split('-').at(-1))
      const prior=i?Number(runs[i-1].id.split('-').at(-1)):Number(plan.campaign.slice(8))
      assert(Number.isSafeInteger(start) && start>=prior+(i?plan.seconds*1000:0),'archive arm chronology')
    }
    checkArchive(plan,r)
    if(r.pass)assert(r.recovered && r.backlog && !r.failures.length && r.compactions>=2)
    if(plan.seconds===3600) {
      const match=names.filter(n=>/^window-w\d+\.json$/.test(n)).map(load).filter(w=>w.id===r.id)
      assert.equal(match.length,1)
      const w=match[0],a=w.independent
      assert(w.campaignId===plan.campaign && a.evidenceSha256===r.dbSha256 &&
        a.resultSha256===r.resultSha256 && a.workloadHash===r.workload && a.verified===r.verified &&
        a.bundleSha256===plan.frozen.worker && a.driverSha256===plan.frozen.driver &&
        a.sustainedSha256===plan.frozen.sustained && a.pass===r.pass && a.p99Ms===r.p99Ms)
      if(plan.archiveMode) {
        const label=names.filter(n=>/^window-w\d+\.json$/.test(n)).find(n=>load(n).id===w.id)!.slice(7,-5)
        assert(names.includes('overlap-'+label+'.json'))
        const witness=load('overlap-'+label+'.json')
        assert(witness.planSha256===hash(JSON.stringify(plan)) && witness.id===w.id &&
          !witness.sources.changes.length && !witness.sources.harness.childHashMismatches.length &&
          !witness.sources.planHashMismatchesAtChildRefs.length && w.variant===r.variant &&
          witness.sources.harness.sourceSha256===witness.sources.frozen.sourceSha256)
        const keys=Object.keys(plan.frozen).filter(k=>!['dotdo','primitives','worker'].includes(k)).sort()
        assert(keys.length===15 && keys.every(k=>hex(plan.frozen[k])))
        assert.equal(r.archiveInventory.bindingSha256,hash(JSON.stringify([plan.archiveMode,w.variant,
          r.archiveInventory.lanes,8192,w.dotdo,w.primitives,plan.frozen.worker,...keys.map(k=>[k,plan.frozen[k]])])))
        assert.deepEqual(r.archiveInventory,a.archiveInventory)
      }
      if(plan.diagnostics)assert(a.stallWitnessSha256===plan.frozen.witness && w.reported.stalls)
    }
  }
  return {file,seconds:plan.seconds,arms:runs.length,passed:runs.filter((r:{pass:boolean})=>r.pass).length,
    verified:expected*runs.length,diagnostics:!!plan.diagnostics,scored:false}
})
// Bind every percentile observation to a unique, settled pair. Recompute
// both summaries from ordered per-arm records and retain failed trials.
const latencyFiles=names.filter(s=>s.startsWith('latency-'))
assert.deepEqual(latencyFiles,paired.map(p=>p.file.replace('receipt-','latency-')))
const latency=latencyFiles.map(file=>{
  const name=file.replace('latency-','receipt-')
  const {plan,runs}=load(name),m=load(file)
  assert(m.receiptSHA256===checksums.get(name) && m.campaign===plan.campaign &&
    m.rate===plan.rate && m.seconds===plan.seconds && m.scored===false &&
    m.allPassed===runs.every((r:{pass:boolean})=>r.pass) &&
    [1,3].includes(plan.pairs) && m.measured.length===runs.length)
  type Sample={pair:number,candidate:boolean,p50:number,p95:number,p99:number}
  const samples:Sample[]=m.measured
  for(const [i,r] of runs.entries()) {
    const s=m.measured[i]
    for(const key of ['id','dbSha256','resultSha256','verified','pass','candidate','pair'])assert.equal(s[key],r[key])
    assert(s.clock===m.measured[0].clock && [2,3].includes(s.clock) && s.n===s.verified &&
      s.p99===r.p99Ms && (s.n>=100 || s.p99===s.max))
    const q=[s.p50,s.upperMiddle,s.p95,s.p99,s.max]
    assert(q.every((n,i)=>Number.isFinite(n) && n>0 && (i===0 || q[i-1]<=n)))
    if('p50Ms' in r || 'p95Ms' in r)assert(s.p50===r.p50Ms && s.p95===r.p95Ms)
    if(plan.seconds===3600) {
      const w=names.filter(n=>/^window-w\d+\.json$/.test(n)).map(load).find(w=>w.id===r.id)
      assert.deepEqual(w.independent.timings.commitToQuery,{n:s.n,p50:s.p50,p95:s.p95,p99:s.p99,max:s.max})
    }
  }
  const description=Object.fromEntries((['p50','p95','p99'] as const).map(key=>{
    const byPair=(arm:boolean)=>samples.filter(s=>s.candidate===arm).map(s=>s[key])
    const a=byPair(false),b=byPair(true)
    const median=(values:number[])=>[...values].sort((x,y)=>x-y)[(values.length-1)/2]
    const control=median(a),candidate=median(b)
    return [key,{control,candidate,ratio:control/candidate,perPair:a.map((v,i)=>v/b[i])}]
  }))
  assert.deepEqual(m.description,description)
  return {file,description,allPassed:m.allPassed,scored:false}
})
// Fixed-file screen. Aggregate wall percentiles from raw warm samples.
// The process CPU and memory readings are descriptive, never a provider bill.
for(const name of names.filter(n=>n.startsWith('inventory-width-'))) {
  const screen=load(name)
  const widths=[1,2,4]
  assert(screen.schema===1 && screen.smoke===false && screen.handles===8192 && screen.count===3688 &&
    screen.warmPerPass===20 && screen.runs.length===9 && hex(screen.namesSha256) &&
    count(screen.bytes)>0 && screen.summary.length===3)
  const quantiles=(rows:number[])=>{
    const a=[...rows].sort((a,b)=>a-b)
    assert(a.every(x=>x>0 && x<25000))
    return {p50:a[Math.ceil(a.length*.5)-1],p95:a[Math.ceil(a.length*.95)-1]}
  }
  for(const [i,r] of screen.runs.entries()) {
    const pass=Math.floor(i/3),width=widths[(i+pass)%3]
    assert(r.width===width && r.pass===pass+1 && r.workers===(width===1?0:width) &&
      !r.failures && r.completed===21 && r.hashBarriers===21 && r.statBarriers===21 &&
      r.visits===screen.count*21 && r.bytesRead===screen.bytes*21 &&
      r.perScan.length===width && r.peakReserved===(width===1?screen.count:8192) &&
      r.warm.n===20 && r.warmWallMs.length===20)
    for(const key of ['files','bytes'])
      assert.equal(r.perScan.reduce((n:number,v:Record<string,number>)=>n+count(v[key]),0),
        key==='files'?screen.count:screen.bytes)
    assert.deepEqual(quantiles(r.warmWallMs),r.warm.wallMs)
  }
  for(const [index,s] of screen.summary.entries()) {
    const arms=screen.runs.filter((r:{width:number})=>r.width===s.width)
    assert(s.width===widths[index] && arms.length===3 && s.n===60)
    assert.deepEqual(quantiles(arms.flatMap((r:{warmWallMs:number[]})=>r.warmWallMs)),s.wallMs)
    assert.equal(s.peakRssBytes,Math.max(...arms.map((r:{peakRssBytes:number})=>count(r.peakRssBytes))))
  }
}
const compactRehearsals=['1797549712849','1797550947083'].map((id,index)=>{
  const matched=settled.find(v=>v.id===id)
  const p=load('pilot-'+id+'.json')
  assert(matched?.status==='passed' && matched.scenario===(index?'acceptance':'branches') && p.serving &&
    p.stats.requests<=p.limits.clientRequests && p.stats.mutations<=p.limits.attemptedMutations &&
    p.stats.bytes<=p.limits.requestBytes && p.stats.queryReads<=p.limits.queryReads &&
    Date.parse(p.inventory.verified)-Date.parse(p.started)<p.limits.seconds*1000)
  return {id,scenario:matched.scenario,worker:hour.bundleSha256,scope:'disposable preview',verified:true}
})
assert(settled.some(v=>v.id==='1797550453628' && v.status==='rejected'))
assert(settled.some(v=>v.id==='1797545228064' && v.status==='passed'))
// Three predeclared comparisons on identical sources, workload and schedule.
// Reconstruct ranks from ten-minute blocks without pooling observations across trials.
function localRepeat() {
  const data=load('query-series.json')
  assert(data.unit==='ms' && data.sample==='queryUTC-commitMs' && data.offersPerBlock===1200 && data.series.length===6)
  const ranks=(values:number[])=>{
    const sorted=[...values].sort((a,b)=>a-b)
    const at=(p:number)=>sorted[Math.ceil(sorted.length*p/100)-1]
    return {n:sorted.length,p50:at(50),p95:at(95),p99:at(99),max:sorted.at(-1)!}
  }
  const arms=data.series.map((entry:{label:string,windowSha256:string,blocks:[number,number][][]},i:number)=>{
    const {label,blocks}=entry,file='window-'+label+'.json'
    assert(label==='w'+(i+10) && checksums.get(file)===entry.windowSha256 && blocks.length===6)
    const w=load(file),a=w.independent,o=load('overlap-'+label+'.json')
    const {plan,runs}=load(w.campaignId+'.json'),r=runs[i%2]
    assert(plan.archiveMode==='lanes4' && plan.diagnostics && plan.rate===2 && plan.seconds===3600 &&
      plan.pairs===1 && r.id===w.id && r.pass && a.pass && r.candidate===[0,3,4].includes(i) &&
      w.transport==='local' && a.verified===7200 && a.proofs===a.cuts*6 && a.attempts===7920 &&
      o.sources.harness.sourceFiles===32 && hex(o.sources.harness.sourceSha256) && o.measurement.overlap)
    const values=blocks.map(block=>{
      let prior=0
      assert(block.length>0 && block.length<=1200)
      const rows=block.flatMap(([ms,n])=>{
        assert(count(ms)>prior && ms<=a.oldestPendingMs && count(n)>0 && n<=1200)
        prior=ms
        return Array<number>(n).fill(ms)
      })
      assert.equal(rows.length,1200)
      return rows
    })
    const full=ranks(values.flat())
    assert.deepEqual(full,a.timings.commitToQuery)
    return {label,campaign:w.campaignId,candidate:r.candidate,begin:Date.parse(w.startedAt),
      source:o.sources.harness.sourceSha256,bundle:a.bundleSha256,workload:a.workloadHash,node:plan.node,
      full,blocks:values.map(ranks),pending:a.timings.pending,reads:r.queryReads,puts:r.publication.putAttempts,
      rss:a.archiveInventory.peakRssBytes,proofs:a.proofs,compactions:r.compactions}
  }) as {label:string,campaign:string,candidate:boolean,begin:number,source:string,bundle:string,workload:string,node:string,
    full:ReturnType<typeof ranks>,blocks:ReturnType<typeof ranks>[],pending:ReturnType<typeof ranks>,
    reads:number,puts:number,rss:number,proofs:number,compactions:number}[]
  assert(new Set(arms.map(a=>a.campaign)).size===3)
  assert(arms.every((a,i)=>a.source===arms[0].source && a.workload===arms[0].workload &&
    a.bundle===arms[0].bundle && a.node===arms[0].node && a.begin-arms[0].begin<86400000 &&
    (i===0 || a.begin-arms[i-1].begin>=3600000)))
  const ratios=(select:(a:typeof arms[number])=>ReturnType<typeof ranks>)=>
    Object.fromEntries((['p50','p95','p99'] as const).map(key=>{
      const pairs=[0,2,4].map(i=>{
        const [c,v]=arms[i].candidate?[arms[i+1],arms[i]]:[arms[i],arms[i+1]]
        assert(c.campaign===v.campaign && !c.candidate && v.candidate)
        return select(c)[key]/select(v)[key]
      })
      return [key,{pairs,median:[...pairs].sort((a,b)=>a-b)[1]}]
    }))
  return {arms,query:ratios(a=>a.full),lastTenMinutes:ratios(a=>a.blocks[5]),pending:ratios(a=>a.pending),
    scored:false,scope:'Local one owner and one projector at two offers per second. Price and capacity unknown.'}
}
const summary={localRepeat:localRepeat(),compactRehearsals,topology,paired,latency,live,aborted:[...rejected],account:'Semantics.dev',evidenceFiles:names.length,evidenceRoot:hash(JSON.stringify([...checksums])),
  servingPilots:pilots.size,servingWorkloads:counts,observations:totals,servingEnvelopeUSD:micro/1e6,
  firstPilotEstimate:'Retrospective from the same acceptance profile',analytics,windows,
  scope:'Only archived trials. Excludes operator authentication, standalone inventories, local resources, private observer cost and unmetered activity. Envelope uses marginal pricing assumptions and excludes account-wide rounding. A cleanup pass confirms the recorded trial only.',
  invoiceUSD:null,allInUSD:null,certified10x:false}
assert(process.argv.length===2 || process.argv.length===3 && process.argv[2]==='--full')
console.log(JSON.stringify(process.argv[2]?{...summary,settled}:summary,null,2))
