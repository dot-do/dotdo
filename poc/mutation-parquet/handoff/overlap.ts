// Supplemental evidence for the one-owner local hours, after handoff/window.ts.
// node poc/mutation-parquet/handoff/overlap.ts w2 <closed-directory>
// node poc/mutation-parquet/handoff/overlap.ts w5 <closed-directory> <receipt-pairs.json>
// Reads immutable, hash-bound evidence only. A witness cannot change admission,
// certify a process restart or substitute for the full independent replay.
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {createReadStream,existsSync,lstatSync,readFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {dirname,join,posix,resolve} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {pathToFileURL} from 'node:url'
import {isDeepStrictEqual} from 'node:util'

const root=resolve(import.meta.dirname,'../../..')
const primitives=resolve(root,'../primitives.org.ai')
const hash=(data:string|Uint8Array)=>createHash('sha256').update(data).digest('hex')
const digest=(data:unknown)=>hash(JSON.stringify(data))
const hex=/^[0-9a-f]{64}$/
class Invalid extends Error {}
function check(ok:unknown,code:string):asserts ok { if (!ok) throw new Invalid(code) }
function json(path:string) {
  const info=lstatSync(path)
  check(info.isFile() && info.size<=4<<20,'report_size')
  const bytes=readFileSync(path)
  return {data:JSON.parse(bytes.toString()),sha:hash(bytes)}
}
async function verifyFile(file:string,bytes:number,expected:string) {
  const info=lstatSync(file)
  check(info.isFile() && info.size===bytes && bytes<=1<<30,'size')
  const sha=createHash('sha256')
  for await(const chunk of createReadStream(file)) sha.update(chunk)
  check(sha.digest('hex')===expected,'database_hash')
  check(['-wal','-shm','-journal'].every(s=>!existsSync(file+s)),'active_database')
}

type Refs={dotdo:string,primitives:string}
type Frozen=Refs & Record<string,string>
const pinned:Record<string,string>={
  driver:'bench/driver.ts',sustained:'bench/sustained.ts',runner:'bench/window.ts',pair:'bench/receipt-pairs.ts',
  audit:'bench/audit-window.ts',archive:'src/archive-inventory.ts',local:'src/local.ts',
  client:'src/client.ts',trigger:'src/trigger.ts',
  witness:'bench/stall-witness.ts',service:'src/archive.ts',
  profile:'bench/archive-profile.ts',archiveStats:'src/archive-stats.ts',
  archivePool:'src/archive-lanes.ts',archiveLane:'src/archive-lane.ts',
}
const refs=({dotdo,primitives}:Refs)=>({dotdo,primitives})

// Reconstruct first-party host sources at the declared commits. Include static,
// type-only and literal dynamic imports, the sibling export source and package
// lock. The actual installed dist files and uncommitted edits cannot be recovered
// from a git ref. The bundled Worker is bound separately via its recorded SHA.
function manifest(revision:Refs,paired:boolean) {
  const ts=createRequire(join(root,'packages/runtime/package.json'))('typescript') as {
    preProcessFile:(source:string)=>{importedFiles:{fileName:string}[]}
  }
  const files:Record<string,string>={}
  const sibling='digital-objects/'
  function visit(path:string) {
    if(Object.hasOwn(files,path)) return
    check(/^[\w./-]+\.(ts|json)$/.test(path) && !path.includes('..') && !path.startsWith('/'),'import_path')
    const other=path.startsWith(sibling)
    const ref=other?revision.primitives:revision.dotdo
    check(/^[a-f0-9]{40}$/.test(ref),'revision')
    const blob=ref+':packages/'+(other?path:'runtime/'+path)
    const source=execFileSync('git',['cat-file','blob',blob],{cwd:other?primitives:root,
      env:{...process.env,GIT_NO_LAZY_FETCH:'1'},stdio:['ignore','pipe','ignore']})
    files[path]=hash(source)
    if(path.endsWith('.json')) return
    for(const {fileName:id} of ts.preProcessFile(source.toString()).importedFiles) {
      if(id.startsWith('.')) visit(posix.join(dirname(path),id))
      else if(id==='digital-objects/durable-contract') visit(sibling+'src/durable-contract.ts')
      else check(/^(node:|hyparquet(?:$|\/)|hyparquet-writer$|esbuild$|miniflare$)/.test(id),'untracked_import')
    }
  }
  visit('package.json')
  visit('package-lock.json')
  visit(sibling+'package.json')
  visit(pinned.runner)
  if(paired) visit(pinned.pair)
  // A new URL passed to Worker is invisible to TypeScript import discovery.
  if(files[pinned.archivePool] || files[pinned.profile]) visit(pinned.archiveLane)
  const entries=Object.keys(files).sort().map(k=>[k,files[k]])
  return {files,sha256:digest(entries),count:entries.length}
}

export function provenance(revision:Frozen,frozen?:Frozen) {
  const child=manifest(revision,!!frozen)
  const mismatches=(m:ReturnType<typeof manifest>,expected:Frozen,keys:string[]) =>
    keys.filter(k=>m.files[pinned[k]]!==expected[k])
  const childHashMismatches=mismatches(child,revision,revision.archiveMode ? Object.keys(pinned) : ['driver','sustained'])
  if(revision.archiveMode) check(!childHashMismatches.length,'archive_host_sources')
  const harness={...refs(revision),sourceFiles:child.count,sourceSha256:child.sha256,childHashMismatches}
  if(!frozen) return {harness}
  const plan=isDeepStrictEqual(refs(revision),refs(frozen))?child:manifest(frozen,true)
  const keys=Object.keys(pinned).filter(k=>
    (!['witness','service'].includes(k) || !!plan.files[pinned.witness]) &&
    (!['profile','archiveStats','archivePool','archiveLane'].includes(k) || !!plan.files[pinned.profile]))
  if(revision.archiveMode) check(plan.sha256===child.sha256 && keys.length===Object.keys(pinned).length,'archive_build')
  if(revision.stallWitness) check(revision.stallWitness===frozen.witness,'witness')
  check(!mismatches(plan,frozen,keys).length,'frozen_sources')
  check(frozen.worker===revision.bundle && frozen.driver===revision.driver &&
    frozen.sustained===revision.sustained,'frozen_build')
  const changes=[...new Set([...Object.keys(plan.files),...Object.keys(child.files)])].sort()
    .filter(k=>plan.files[k]!==child.files[k])
    .map(path=>({path,frozen:plan.files[path]??null,child:child.files[path]??null}))
  return {harness,frozen:{...refs(frozen),sourceFiles:plan.count,sourceSha256:plan.sha256},
    planHashMismatchesAtChildRefs:mismatches(child,frozen,keys),changes}
}

function quantiles(samples:number[]) {
  samples.sort((a,b)=>a-b)
  const percentile=(p:number)=>samples[Math.ceil(p*samples.length)-1]
  return {n:samples.length,p50:percentile(.5),p95:percentile(.95),p99:percentile(.99),max:percentile(1)}
}

type Timing={idx:number,seq:number,due:number,submitted:number,sent:number,received:number,
  commitMs:number,queryMs:number,seen:number,queryUTC:number,seenUTC:number}
function observe(db:DatabaseSync,raw:ReturnType<typeof json>['data']) {
  function event(kind:string) {
    const events=db.prepare('SELECT at,value FROM events WHERE kind=?').all(kind)
    check(events.length===1,'missing_event')
    return {at:Number(events[0].at),data:JSON.parse(String(events[0].value))}
  }
  const stored=event('result').data
  const {sha256,evidenceBytes,http,sql,storage,environment,...run}=raw
  check(isDeepStrictEqual({...stored,evidencePath:'evidence.sqlite'},run),'result_event')
  const {fixed:f,interrupted:fault,verified:n}=run
  const v3=f.version===3 && f.clock==='utc-endpoints-v1'
  check((v3 || f.version===2) && f.owners===1 && f.format==='local' && f.offerSeconds===3600 &&
    run.exact && n===run.offered && n===run.planned && n===f.offerSeconds*run.rate &&
    n>0 && n<=100000 && run.workloadHash===digest(f),'local_hour')
  const start=event('offer').data.start
  const end=start+Math.min(f.offerSeconds*1000,run.offerMs)
  const stop=event('interruption')
  check(Math.abs(Date.parse(run.startedAt)+run.warmupMs-start)<.002 && stop.data.began>=start+1800000 &&
    stop.data.began<=fault && fault<=stop.at && stop.at<end,'interruption_clock')
  // Order by source position, never by the time the independent sink saw a row.
  const fields=v3?'j.queryUTC,j.seenUTC':'j.queryMs AS queryUTC,j.seen AS seenUTC'
  const rows=db.prepare('SELECT a.idx,a.due,a.submitted,a.sent,a.received,j.seq,j.commitMs,j.queryMs,j.seen,'+
    fields+' FROM journal j JOIN arrivals a USING(idx) WHERE j.raw IS NOT NULL AND a.receipt IS NOT NULL '+
    'AND a.error IS NULL ORDER BY j.seq').all() as unknown as Timing[]
  check(rows.length===n,'incomplete')
  const latencies:number[]=[],pending:number[]=[],prefixPending:number[]=[],dispatch:number[]=[]
  let prefix=0,prefixUTC=0,lastOffer=0,dispatched=0,duringOffer=0
  const ready:number[]=[]
  for(const [i,r] of rows.entries()) {
    check(r.seq===i+1 && Object.values(r).every(Number.isFinite) &&
      Math.abs(r.due-start-r.idx*1000/run.rate)<.002 && r.due<=r.submitted+2 &&
      r.submitted<=r.sent && r.sent<=Math.min(r.received,r.seen,r.queryMs),'arrival_clock')
    if(r.due<end && r.received<end) lastOffer=Math.max(lastOffer,Math.min(r.due,r.submitted))
    prefix=Math.max(prefix,r.seen)
    prefixUTC=Math.max(prefixUTC,r.seenUTC)
    latencies.push(r.queryUTC-r.commitMs)
    dispatch.push(r.queryMs-r.sent)
    pending.push(Math.max(r.queryUTC,r.seenUTC)-r.commitMs)
    prefixPending.push(Math.max(r.queryUTC,prefixUTC)-r.commitMs)
    ready.push(Math.max(prefix,r.received,r.queryMs))
    if(r.sent>=fault) {
      dispatched++
      if(Math.max(r.queryMs,r.seen,r.received)<end) duringOffer++
    }
  }
  const timing={commitToQuery:quantiles(latencies),dispatchToQuery:quantiles(dispatch),pending:quantiles(pending)}
  for(const [key,value] of Object.entries(timing)) check(isDeepStrictEqual(value,run.timings[key]),'latencies')
  // A stronger witness requires a newly scheduled offer after the interruption,
  // its ACK, every sink row through its sequence and a complete six-probe cut
  // covering it before a later successfully dispatched and acknowledged offer.
  // Journal publication additionally requires a confirmed managed source vector.
  const joint=run.variant.includes('-journal')
  let covered=0,cuts=0,eligible=0,first:{seq:number,cut:number,recoveryMs:number}|undefined
  for(const e of db.prepare("SELECT at,value FROM events WHERE kind='cut' ORDER BY rowid").iterate()) {
    const c=JSON.parse(String(e.value)),at=Number(e.at)
    const target=Number(c.target.heads[0].seq)
    cuts++
    check(c.target.heads.length===1 && c.proof.length===6 && c.observed<=at &&
      target===c.audited && target>=covered && target<=n,'cut')
    for(let i=covered;i<target;i++) {
      check(rows[i].queryMs===c.observed && (!v3 || rows[i].queryUTC===c.observedUTC),'first_query')
    }
    covered=target
    if(c.final || at>=lastOffer || c.began<stop.at || (joint && !c.confirmation)) continue
    if(joint) check(c.confirmation.at<=at && isDeepStrictEqual(c.confirmation.heads,c.target.heads),'confirmation')
    while(eligible<covered && ready[eligible]<=at) {
      const r=rows[eligible++]
      if(r.due>=stop.at && r.submitted>=stop.at) first??={seq:r.seq,cut:cuts,recoveryMs:at-fault}
    }
  }
  check(cuts===run.cuts && covered===n,'cut_count')
  return {clock:v3?'utc-endpoints-v1':'v2-extrapolated',...timing,
    contiguousSinkAndQueryMs:quantiles(prefixPending),dispatchedAfterFault:dispatched,
    acknowledgedReadAndSeenBeforeEnd:duringOffer,reportedRecoveryMs:run.recovered===null?null:run.recovered-fault,
    requiresManagedConfirmation:joint,overlap:first??null}
}

async function audit(label:string,dir:string,pair?:string) {
  check(/^[a-z][a-z0-9-]{0,30}$/.test(label),'label')
  const record=json(join(import.meta.dirname,'evidence','window-'+label+'.json'))
  const {data:w}=record,a=w.independent
  const result=join(dir,'result.json'),file=join(dir,'evidence.sqlite')
  const {data:r,sha}=json(result)
  check(sha===a.resultSha256 && a.evidenceSha256===r.sha256 && a.evidenceBytes===r.evidenceBytes &&
    r.evidencePath==='evidence.sqlite' && r.id===w.id && /^[a-z0-9-]{1,100}$/.test(r.id) &&
    r.campaignId===w.campaignId && r.variant===w.variant && r.startedAt===w.startedAt &&
    isDeepStrictEqual(refs(w),refs(r.revision)) && r.revision.bundle===a.bundleSha256 &&
    r.revision.driver===a.driverSha256 && r.revision.sustained===a.sustainedSha256 &&
    hex.test(a.bundleSha256) && r.workloadHash===a.workloadHash && a.exact===true && a.scored===false &&
    r.pass===a.pass && r.verified===a.verified && isDeepStrictEqual(r.timings,a.timings),'summary')
  const receipt=pair?json(pair):undefined
  check(!!receipt===r.campaignId.startsWith('receipt-'),'expected_pair')
  const mode=receipt?.data.plan.archiveMode
  check(!!mode===!!r.inventory && !!mode===!!a.archiveInventory && !!mode===!!r.revision.archiveMode &&
    !!mode===r.variant.includes('-lanes'),'archive_profile')
  if(receipt) {
    const {plan,runs}=receipt.data
    check(!!plan.diagnostics===!!r.stalls && !!plan.diagnostics===!!r.revision.stallWitness,'diagnostic_mode')
    if(plan.diagnostics) {
      check(r.stalls?.schema===1 && r.stalls.unfinished===0 && hex.test(r.revision.stallWitness),'diagnostic_revision')
    }
    const matches=runs.filter((x:{id:string})=>x.id===r.id)
    check(plan.campaign===r.campaignId && plan.rate===r.rate && plan.seconds===r.seconds &&
      plan.intervalMs===w.intervalMs && !!plan.frozen && matches.length===1 && matches[0].dbSha256===r.sha256 &&
      matches[0].resultSha256===sha && matches[0].pass===a.pass && matches[0].workload===a.workloadHash,
      'pair_receipt')
    if(mode) {
      const entry=matches[0],v=a.archiveInventory
      const lanes=entry.candidate?(mode==='lanes4'?4:2):1
      const journal=mode==='lanes-only' || lanes>1
      const label=(journal?'checkpoint-one-session-receipt-journal-overlap':'checkpoint')+'-lanes'+lanes
      const revision=r.revision
      const binding=digest([mode,label,lanes,8192,revision.dotdo,revision.primitives,revision.bundle,
        ...Object.keys(pinned).sort().map(k=>[k,revision[k]])])
      check((mode==='lanes-only' || mode==='lanes' || mode==='lanes4') && typeof entry.candidate==='boolean' &&
        entry.childSignal===null && entry.childStatus===(r.pass?0:1) &&
        !existsSync(join(dir,'result.pending')) && !existsSync(join(dir,'state')) &&
        plan.archiveHandles===8192 && revision.archiveMode===mode && revision.archiveHandles==='8192' &&
        revision.archiveLanes===String(lanes) && r.variant===label && entry.variant===label &&
        r.id.startsWith(label+'-1-1-'+r.rate+'-3600-') && revision.archiveBinding===binding &&
        v.bindingSha256===binding && v.mode===mode &&
        v.lanes===lanes && v.handles===8192 && isDeepStrictEqual(entry.archiveInventory,v) &&
        entry.p50Ms===a.timings.commitToQuery.p50 && entry.p95Ms===a.timings.commitToQuery.p95 &&
        entry.p99Ms===a.timings.commitToQuery.p99 && entry.oldestPendingMs===a.oldestPendingMs &&
        entry.verified===a.verified && entry.elapsedMs===a.elapsedMs,'archive_receipt')
      for(const key of ['lanes','handles','attempts','completed','inlineCompleted','parallelCompleted',
        'failures','timeouts','cancelled','rejected','incomplete','hashBarriers','statBarriers','empty','files','bytes',
        'perLane','peakReserved','peakQueue','poolStarts','poolRestarts','queueMs','listMs','hashMs','statMs',
        'processCpuMicros','peakRssBytes','totalMs'])
        check(isDeepStrictEqual(v[key],r.inventory.stats[key]),'archive_counters')
    }
  }
  const sources=provenance(r.revision,receipt?.data.plan.frozen)
  await verifyFile(file,r.evidenceBytes,r.sha256)
  const db=new DatabaseSync(pathToFileURL(file).href+'?immutable=1&mode=ro',{readOnly:true})
  let measurement
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY')
    measurement=observe(db,r)
    if(mode) {
      const times:number[]=[]
      for(const event of db.prepare("SELECT value FROM events WHERE kind IN ('offer','cut','sink-lag','interruption') ORDER BY rowid").iterate()) {
        const {sweep}=JSON.parse(String(event.value))
        for(const scan of sweep.scans) {
          check(scan.ok===true && scan.ordinal===times.length+1 && scan.elapsedMs>=0 && scan.elapsedMs<25_000 &&
            scan.elapsedMs===scan.endPerfMs-scan.startPerfMs,'archive_scan')
          times.push(scan.elapsedMs)
        }
      }
      check(times.length===a.archiveInventory.completed &&
        isDeepStrictEqual(quantiles(times),a.archiveInventory.elapsedMs),'archive_elapsed')
    }
  } finally { db.close() }
  await verifyFile(file,r.evidenceBytes,r.sha256)
  check(json(result).sha===sha,'changed_result')
  return {label,id:r.id,windowSha256:record.sha,resultSha256:sha,evidenceSha256:r.sha256,
    scope:'Committed host sources and lockfile only. Installed artifacts and uncommitted edits unknown.',
    planSha256:receipt && digest(receipt.data.plan),workerSha256:a.bundleSha256,sources,
    independentPass:a.pass,scored:false,measurement}
}

if(import.meta.main) {
  try {
    check(process.argv.length===4 || process.argv.length===5,'usage')
    const output=await audit(process.argv[2],process.argv[3],process.argv[4])
    console.log(JSON.stringify(output,null,2))
    if(!output.measurement.overlap) process.exitCode=1
  } catch(error) {
    console.error(JSON.stringify({invalid:error instanceof Invalid?error.message:'unreadable_evidence',scored:false}))
    process.exitCode=2
  }
}
