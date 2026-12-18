import {createHash} from 'node:crypto'
import {createReadStream, existsSync, lstatSync, readdirSync, readFileSync, statSync} from 'node:fs'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {pathToFileURL} from 'node:url'
import {isDeepStrictEqual} from 'node:util'
import {gunzipSync} from 'node:zlib'
import type {Head,Receipt,Scope,Version} from 'digital-objects/durable-contract'
import type {Doc,Edge,Pin,ProjectionMeter,Query,Stats} from '../src/projection/model.ts'
import type {Bucket} from '../src/projection/files.ts'
import type {summarizeTrial} from '../src/telemetry-model.ts'
import type {ArchiveScan} from '../src/local.ts'
import type {Result} from './sustained.ts'

// Offline referee for bench/window.ts and preview/window.ts. Nothing from the measured driver,
// its generator, clock or truth model is imported at runtime.
type HostedHttp={requests:number,mutations:number,bytes:number,queryReads:number,queryBytes:number,
  retries:number,denials:number,applicationErrors:number,transportErrors:number,managedPolls:number,
  mutationRetries:number}
type Report = Result & {sha256:string, http:Pick<HostedHttp,'requests'|'denials'|'applicationErrors'>,
  sql:{receipts:number,complete:boolean,pendingBefore:number,pendingAfter:number}}
type Entry = {idx:number, raw:string, row:Version, sent:number, seen:number, seenUTC:number,
  query:number, queryUTC:number, first:number}
type Cut = {began:number,published:number,observed:number,target:Pin,proof:string[],compact:boolean,
  reverse:boolean,repairing:boolean,final:boolean,delta:number,pending:number,offered:number,
  accepted:number,audited:number,stats:Stats[]}
const hex=/^[a-f0-9]{64}$/
const localScope={tenant:'synthetic',env:'local',ns:'bench.example/test',branch:'main',variant:'control'}
const hostedScope={...localScope,env:'preview',ns:'window.bench.example'}
const scopeOf=(r:Report)=>r.fixed.format==='pipeline'?hostedScope:localScope
const hot='https://schema.org.ai/Dataset', repo='https://github.com/vercel/next.js'
const sha=(text:string|Uint8Array)=>createHash('sha256').update(text).digest('hex')
const zero='0'.repeat(64)

class Invalid extends Error {}
function check(ok:unknown,code:string):asserts ok { if (!ok) throw new Invalid(code) }
function same(a:unknown,b:unknown,code:string) { check(isDeepStrictEqual(a,b),code) }
const natural=(x:number)=>Number.isSafeInteger(x) && x>=0
const near=(a:number,b:number)=>Math.abs(a-b)<.002
const hash=(x:unknown)=>sha(JSON.stringify(x))
function ordered(v:unknown):unknown {
  if (Array.isArray(v)) return v.map(ordered)
  if (!v || typeof v!=='object') return v
  return Object.fromEntries(Object.entries(v).sort(([a],[b])=>a<b?-1:1).map(([k,x])=>[k,ordered(x)]))
}
const canonical=(x:unknown)=>JSON.stringify(ordered(x))
function summary(values:number[]) {
  values.sort((a,b)=>a-b)
  const at=(p:number)=>values[Math.ceil(values.length*p)-1]??null
  return {n:values.length,p50:at(.50),p95:at(.95),p99:at(.99),max:at(1)}
}
const head=({tenant,env,ns,branch,variant,owner,obj,seq,digest,epoch,gen}:Head):Head=>
  ({tenant,env,ns,branch,variant,owner,obj,seq,digest,epoch,gen})
// H1–H6 sent the managed override on the next ordinary poll after
// observing new sink bytes. Keep those published runner hashes replayable.
const legacyHosted=new Set([
  '91ffbf6c15c13dba4259ffc8488eee1b84e88347aadbcf1b6b532bbc05c00b0f',
  '1a7e9238a0ba5ebd9b09c5b3dd77b693928f6f56d7ef20bdc00600902feda3bc',
  '26186dbc835ae7802465533a36a4470852fa89bec2f04f9a12b20e444108f455'
])
function hostedCadence(report:Report) {
  const r=report.revision
  check(typeof r==='object','hosted_revision')
  const {runner,cadence,cadenceSha256,frontiers,bundle,wire,checker}=r
  if(legacyHosted.has(runner)) {
    check(cadence===undefined && cadenceSha256===undefined,'legacy_protocol')
    return undefined
  }
  check(cadence==='every-eligible-v1' && [runner,frontiers,bundle,wire,checker].every(v=>hex.test(v)) &&
    cadenceSha256===hash([cadence,runner,frontiers,bundle,wire,checker]),'hosted_protocol')
  return cadenceSha256
}

function workload(report:Report) {
  const f=report.fixed
  const hosted=f.format==='pipeline'
  if(hosted) {
    const {id,revision,variant,campaignId,seconds}=report
    check((variant==='control' || variant==='compact') && (seconds===120 || seconds===3600) &&
      /^hosted-(control|compact)-(120|3600)-[0-9]{13}$/.test(id) && id.startsWith('hosted-'+variant+'-'+seconds+'-') &&
      /^[a-z0-9-]{1,40}$/.test(campaignId) && typeof revision==='object' && hex.test(revision.runner) &&
      report.transport==='pipeline' && report.rate===1 && f.owners===1 && f.projectors===1 && f.intervalMs===15000 &&
      f.maxInflight===256 && f.maxOffered===seconds && f.maxCalls===(seconds===120?600:8000) &&
      f.maxEvidenceBytes===(512<<20) && f.maxArchiveBytes===(64<<20) && f.maxFileBytes===(16<<20) &&
      f.recoveryHours===24 && report.evidenceBytes<=f.maxEvidenceBytes,'hosted_workload')
    same(f.ramp,[1,2,5,10],'hosted_ramp')
  }
  check((f.version===2 || f.version===3 && f.clock==='utc-endpoints-v1') &&
    (hosted || f.format==='local') && f.hot===hot && f.repo===repo &&
    [1,10,100].includes(f.owners) && [1,4,16].includes(f.projectors) &&
    f.order===(f.owners===1?'strict':'vector') && f.slots===Math.max(4,2*f.owners) &&
    f.retryEvery===10 && f.compactEvery===4 && f.deferredReverseEvery===3 &&
    f.p99BudgetMs===(hosted?45000:2500) && f.pendingBudgetMs===(hosted?90000:5000) && f.maxClockDriftMs===10 &&
    f.maxSchedulingLagMs===250 && natural(f.intervalMs) && f.intervalMs>=50 &&
    f.intervalMs<=15000 && report.seconds===f.offerSeconds && f.ramp.includes(report.rate) &&
    f.reserveSeconds===(report.seconds>=3600?300:0) && report.windowSeconds===f.reserveSeconds+report.seconds &&
    natural(report.planned) && report.planned===report.rate*report.seconds && report.planned<=100_000 &&
    f.maxOffered>=report.planned && hash(f)===report.workloadHash,'workload')
  same(f.reads,['all docs','all outgoing','all incoming','hot incoming','typed equality','point'],'read_mix')
  same(f.phases,['create','update','unlink','relink','delete'],'phase_mix')
  const roster=Array.from({length:f.owners},(_,i)=>'writer-'+i)
  check(hash(roster)===f.ownersHash,'roster')
  const ids:string[]=[]
  for(let i=0;ids.length<f.slots && i<1_000_000;i++) {
    const id='post-'+String(i).padStart(6,'0')
    const index=Buffer.from(hash(['Post',id]),'hex').readUInt32BE()%roster.length
    if(index===ids.length%roster.length) ids.push(id)
  }
  check(ids.length===f.slots,'slot_generation')
  return {ids,roster}
}

// Rebuild the business command and the complete owner-produced wire image.
// Deleted docs have an empty body and both explicit link tombstones.
function validate(entry:Entry,receipt:Receipt,ids:string[],roster:string[],scope:Scope,previous?:Entry) {
  const {idx,raw,row}=entry
  const id=ids[idx%ids.length], owner=roster[idx%roster.length]
  const act='bench-'+String(idx).padStart(6,'0')
  const phase=Math.floor(idx/ids.length)%5
  const deleted=phase===4?1:0
  const data=deleted?'':JSON.stringify({tier:idx%2?'1':1,revision:idx})
  const content=deleted?'':sha(act).repeat(6)
  const rel=(ref:string,deleted:0|1=0)=>({verb:'about',ref,deleted})
  const rels=[ [rel(hot),rel(repo)], [], [rel(hot,1)], [rel(hot)], [rel(repo,1),rel(hot,1)] ][phase]
  const intent={type:'Post',id,act,actor:'writer',step:0,key:act,
    event:['create','update','update','update','delete'][phase],...(deleted?{deleted:1}:{data,content,rels})}
  const {ts,seq,obj,digest}=row
  check(natural(ts) && ts>0 && hex.test(obj) && (!previous || previous.row.obj===obj) &&
    seq===String(previous?Number(previous.row.seq)+1:1),'owner_sequence')
  const route={...scope,owner,gen:1,epoch:1,obj,seq}
  const expected={...route,ts,prev:previous?.row.digest??zero,schema:1,source:'digital-objects',
    session:'window',actor:'writer',act,step:0,event:intent.event,type:'Post',id,deleted,data,content,rels,
    h:BigInt('0x'+hash([data,content]).slice(0,16)).toString()}
  check(sha(canonical(expected))===digest && canonical({...expected,digest})===raw,'version_or_chain')
  same(receipt,{...route,digest,act,step:0,key:act,inputHash:sha(canonical(intent)),
    result:{type:'Post',id}},'receipt')
}

// V3 keeps the monotonic scheduler and UTC owner timestamp in separate
// domains. An epoch offset can accumulate during a long run. Bound jumps
// between samples and the drift across each individual measurement instead.
function activeClock(db:DatabaseSync,r:Report) {
  if(r.fixed.version===2) return
  const m=r.meters,wall=Date.parse(r.startedAt)
  // Two anchors, offers, initial sends and replies, one observation per cut,
  // the warmup and interruption probes, cut responses and every sink read.
  const expected=2+r.offered+2*r.accepted+r.cuts+1+Number(r.interrupted!==null)+
    6*r.cuts-5*m.sessions+m.archiveReads+m.segmentReads
  check(natural(expected) && expected===m.clockSamples &&
    db.prepare('SELECT count(*) n FROM samples').get()?.n===expected,'clock_samples')
  let last=wall,offset=0,epoch=0,adjacent=0,count=0
  // Different observations can have the same coarse clock value. Consume
  // one sample per dispatch, receipt, observed cut and newly read object.
  const pairs=new Map<string,number>()
  const anchors:{at:number,offset:number}[]=[]
  for(const {mono,utc} of db.prepare('SELECT mono,utc FROM samples ORDER BY rowid').iterate()) {
    check(typeof mono==='number' && mono>=last && mono<=wall+r.activeMs &&
      typeof utc==='number' && natural(utc) && utc>0,'clock_sequence')
    count++
    if(count===1) check(mono===wall && utc===wall,'clock_anchor')
    else if(count<expected) {
      const key=mono+'/'+utc
      pairs.set(key,(pairs.get(key)??0)+1)
    }
    adjacent=Math.max(adjacent,Math.abs(utc-mono-offset))
    epoch=Math.max(epoch,Math.abs(utc-mono))
    if(r.inventory) anchors.push({at:mono,offset:utc-mono})
    last=mono
    offset=utc-mono
  }
  check(count===expected && r.drainMs!==null && last>=wall+r.warmupMs+r.offerMs+r.drainMs-.002,
    'clock_coverage')
  check(epoch===m.maxEpochDriftMs,'clock_epoch')
  const take=(mono:number,utc:unknown)=>{
    check(typeof utc==='number' && natural(utc),'clock_endpoint')
    const key=mono+'/'+utc,remaining=pairs.get(key)
    check(remaining,'clock_endpoint')
    if(remaining===1) pairs.delete(key)
    else pairs.set(key,remaining-1)
    return utc
  }
  // Samples without a dedicated UTC column still have a known interval.
  // Match them one-to-one, earliest deadline first. An offer may overlap
  // several query replies, so independent per-interval counts are unsound.
  const windows:[number,number][]=[]
  const expectIn=(from:number,to:number,n=1)=>{
    check(natural(n) && windows.length+n<=expected,'clock_coverage')
    for(let i=0;i<n;i++) windows.push([from,to])
  }
  const finish=(finalAt:number)=>{
    const objects=Number(db.prepare('SELECT count(*) n FROM objects').get()?.n)
    expectIn(finalAt,last,m.archiveReads-objects)
    const times:number[]=[]
    for(const [key,n] of pairs) {
      const t=Number(key.split('/')[0])
      for(let i=0;i<n;i++) times.push(t)
    }
    check(times.length===windows.length,'clock_coverage')
    // Samples remain in insertion order. Skip consumed runs with path
    // compression, including when several samples share a timestamp.
    const next=new Uint32Array(times.length)
    for(const [from,to] of windows.sort((a,b)=>a[1]-b[1])) {
      let lo=0,hi=times.length
      while(lo<hi) {
        const mid=(lo+hi)>>>1
        if(times[mid]<from) lo=mid+1
        else hi=mid
      }
      while(next[lo]) {
        next[lo]=next[next[lo]]||next[lo]
        lo=next[lo]
      }
      check(times[lo]<=to,'clock_coverage')
      next[lo]=lo+1
    }
  }
  const bindScan=(at:number,utc:number)=>{
    let lo=0,hi=anchors.length
    while(lo<hi) {
      const mid=(lo+hi)>>>1
      if(anchors[mid].at<=at) lo=mid+1
      else hi=mid
    }
    check(lo>0 && lo<anchors.length && natural(utc) &&
      Math.abs(utc-at-anchors[lo-1].offset)<=r.fixed.maxClockDriftMs &&
      Math.abs(utc-at-anchors[lo].offset)<=r.fixed.maxClockDriftMs,'archive_clock')
  }
  return {take,expectIn,finish,adjacent,epoch,count,bindScan}
}

type Clock=ReturnType<typeof activeClock>

function journal(db:DatabaseSync,r:Report,start:number) {
  const {roster,ids}=workload(r)
  const scope=scopeOf(r)
  const logs=new Map(roster.map(owner=>[owner,[] as Entry[]]))
  const indices=new Set<number>()
  const delays={commitToQuery:[] as number[],responseToQuery:[] as number[],dispatchToQuery:[] as number[],
    arrivalToQuery:[] as number[],pending:[] as number[],commitToSink:[] as number[]}
  const submitted:number[]=[],received:number[]=[]
  const clock=activeClock(db,r)
  clock?.expectIn(Date.parse(r.startedAt),start)
  let attempts=0, lag=0, queued=0, skew=0, span=0
  const prior=new Map<string,Entry>()
  const totals=db.prepare('SELECT (SELECT count(*) FROM arrivals) a,(SELECT count(*) FROM journal) j').get()!
  check(totals.a===r.offered && totals.j===r.audited && r.offered===r.accepted &&
    r.accepted===r.committed && r.committed===r.audited && r.audited===r.sinkVerified &&
    r.verified===r.queryable && r.queryable===r.accepted && r.verified>0,'reconciliation')
  const sql='SELECT a.*,j.owner,j.seq,j.digest,j.commitMs,j.queryMs,j.raw,j.seen '+
    (clock?',j.queryUTC,j.seenUTC ':'')+
    'FROM arrivals a JOIN journal j USING(idx) ORDER BY j.owner,j.seq'
  for(const s of db.prepare(sql).iterate()) {
    const {idx,due,submitted:arrival,sent,received:end,commitMs,queryMs,seen,raw}=s
    check(typeof idx==='number' && natural(idx) && idx<r.offered && !indices.has(idx) &&
      typeof raw==='string' && typeof s.receipt==='string' && s.error===null,'arrival')
    check(typeof due==='number' && typeof arrival==='number' && typeof sent==='number' &&
      typeof end==='number' && typeof commitMs==='number' && typeof queryMs==='number' && typeof seen==='number' &&
      near(due,start+idx*1000/r.rate) && arrival>=due-2 && arrival<=sent && sent<=end &&
      sent<=queryMs && sent<=seen && Math.max(queryMs,end,seen)<=Date.parse(r.startedAt)+r.activeMs,'timing')
    const row:Version=JSON.parse(raw)
    check(row.seq===String(s.seq) && row.owner===s.owner && row.digest===s.digest &&
      row.ts===commitMs && s.attempts===(idx%10?1:2),'position_or_attempts')
    clock?.expectIn(arrival,sent)
    const sentUTC=clock?.take(sent,s.sentUTC)??sent
    const endUTC=clock?.take(end,s.receivedUTC)??end
    const queryUTC=clock?s.queryUTC:queryMs,seenUTC=clock?s.seenUTC:seen
    check(typeof queryUTC==='number' && typeof seenUTC==='number' &&
      (!clock || natural(queryUTC) && natural(seenUTC)),'clock_endpoint')
    if(clock) {
      const offset=sentUTC-sent
      span=Math.max(span,Math.abs(endUTC-end-offset),Math.abs(queryUTC-queryMs-offset),
        Math.abs(seenUTC-seen-offset))
    }
    const entry={idx,raw,row,sent,seen,seenUTC,query:queryMs,queryUTC,first:Infinity}
    const log=logs.get(row.owner)
    check(log,'unknown_owner')
    validate(entry,JSON.parse(s.receipt),ids,roster,scope,log.at(-1))
    const earlier=prior.get(row.id)
    check(!earlier || earlier.idx<idx,'same_key_order')
    prior.set(row.id,entry)
    submitted[idx]=arrival
    received[idx]=end
    log.push(entry)
    indices.add(idx)
    attempts+=Number(s.attempts)
    lag=Math.max(lag,arrival-due)
    queued=Math.max(queued,sent-arrival)
    skew=Math.max(skew,sentUTC-commitMs,commitMs-endUTC)
    delays.commitToQuery.push(queryUTC-commitMs)
    delays.responseToQuery.push(queryMs-end)
    delays.dispatchToQuery.push(queryMs-sent)
    delays.arrivalToQuery.push(queryMs-due)
    delays.pending.push(Math.max(queryUTC,seenUTC)-commitMs)
    delays.commitToSink.push(seenUTC-commitMs)
  }
  check(delays.pending.length===r.verified && attempts===r.meters.attempts &&
    r.meters.retries===attempts-r.offered,'arrival_count')
  check(submitted.every((t,i)=>!i || t>=submitted[i-1]) &&
    near(lag,r.meters.maxSchedulingLagMs) && near(queued,r.meters.maxQueuedMs) &&
    (clock?skew===r.meters.maxClockSkewLowerBoundMs:near(skew,r.meters.maxClockSkewLowerBoundMs)),'clock')
  if(clock) check(Math.max(clock.adjacent,span)===r.meters.maxClockDriftMs,'clock_drift')
  const timings=Object.fromEntries(Object.entries(delays).map(([k,v])=>[k,summary(v)]))
  same(timings,r.timings,'latencies')
  check(timings.commitToQuery.p99===r.p99Ms && timings.pending.max===r.oldestPendingMs,'reported_percentiles')
  return {scope,logs,clock,span,submitted,received:received.sort((a,b)=>a-b),attempts,timings,point:ids[0]}
}

// The local sender groups one owner's contiguous journal rows, at most 100.
// Overlapping retransmissions make grouping by first-seen time alone unsound.
// Reconstruct each listed NDJSON file by byte length, then match its SHA.
function archive(db:DatabaseSync,r:Report,logs:Map<string,Entry[]>,clock:Clock) {
  const pending=new Map<string,{size:number,seen:number,seenUTC:number}>()
  const lengths=new Set<number>()
  let bytes=0,longest=0,positions=0
  for(const obj of db.prepare('SELECT * FROM objects').iterate()) {
    const {key,hash,bytes:size,seen}=obj
    check(typeof hash==='string' && hex.test(hash) && key===hash+'.ndjson' && !pending.has(hash) &&
      typeof size==='number' && natural(size) && size>0 && size<=r.fixed.maxFileBytes &&
      typeof seen==='number' && Number.isFinite(seen),'sink_metadata')
    pending.set(hash,{size,seen,seenUTC:clock?.take(seen,obj.seenUTC)??seen})
    lengths.add(size)
    bytes+=size
    longest=Math.max(longest,size)
  }
  const objects=pending.size
  for(const log of logs.values()) {
    const sizes=log.map(e=>Buffer.byteLength(e.raw)+1)
    for(let i=0;i<log.length;i++) {
      let size=0
      for(let end=i;end<Math.min(log.length,i+100);end++) {
        size+=sizes[end]
        if (size>longest) break
        if (!lengths.has(size)) continue
        const group=log.slice(i,end+1)
        const hash=sha(group.map(e=>e.raw).join('\n')+'\n')
        const file=pending.get(hash)
        if(!file) continue
        check(size===file.size,'sink_length')
        pending.delete(hash)
        for(const e of group) {
          if(e.seen===file.seen) check(e.seenUTC===file.seenUTC,'sink_utc')
          e.first=Math.min(e.first,file.seen)
        }
        positions+=group.length
      }
    }
  }
  check(!pending.size,'sink_hash')
  for(const log of logs.values()) for(const e of log) check(e.first===e.seen,'sink_coverage')
  // A terminal reread checks every key already seen. The final list can
  // also discover a late duplicate object for the first time.
  const {archiveBytes,archiveReads,duplicates}=r.meters
  check(archiveBytes>=bytes && archiveBytes<=2*bytes && archiveReads>=objects &&
    archiveReads<=2*objects && positions===r.verified+duplicates,'sink_counters')
  return {objects,bytes,duplicates,reads:archiveReads}
}

// Independent of the launcher. Only the one-hour workload may need up to
// 400 objects for a ten-second rolling policy plus the drain.
export function hostedInventory(seconds:number,count:number) {
  return natural(count) && count>0 && (seconds===120 && count<=125 || seconds===3600 && count<=400)
}

// The hosted coordinator keeps each original compressed object next to SQLite.
// Authenticate raw bytes before bounded decompression. Never follow a path
// supplied by an evidence row outside the dedicated inbox.
function hostedArchive(dir:string,db:DatabaseSync,r:Report,logs:Map<string,Entry[]>,clock?:Clock) {
  const inbox=join(dir,'inbox')
  check(existsSync(inbox) && lstatSync(inbox).isDirectory(),'sink_directory')
  const names=new Set(readdirSync(inbox).map(n=>'inbox/'+n))
  check(hostedInventory(r.seconds,names.size),'sink_inventory')
  const cuts=db.prepare("SELECT at,json_extract(value,'$.observed') observed FROM events WHERE kind='cut' ORDER BY rowid").all()
  const last=Number(cuts.at(-1)?.at)
  const hashes:string[]=[]
  let positions=0,bytes=0,charged=0,reads=0
  const decoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true})
  for(const {key,hash,bytes:size,seen,seenUTC} of db.prepare('SELECT * FROM objects ORDER BY key').iterate()) {
    check(typeof key==='string' && /^inbox\/[a-z0-9-]+\.json(?:\.gz)?$/i.test(key) && names.delete(key) &&
      typeof hash==='string' && hex.test(hash) && typeof size==='number' && natural(size) && size>0 && size<=(8<<20) &&
      typeof seen==='number' && seen<=Date.parse(r.startedAt)+r.activeMs &&
      (seen>last || cuts.some(c=>Number(c.observed)<=seen && seen<=Number(c.at))),'sink_metadata')
    clock?.take(seen,seenUTC)
    const path=join(dir,key)
    const stat=lstatSync(path)
    check(stat.isFile() && stat.size===size && bytes+size<=r.fixed.maxArchiveBytes,'sink_length')
    const file=readFileSync(path)
    check(file.length===size && sha(file)===hash,'sink_hash')
    hashes.push(hash)
    bytes+=size
    // Terminal recheck can discover new objects. Earlier files cost two reads.
    const visits=seen<=last?2:1
    reads+=visits
    charged+=size*visits
    const before=positions
    try {
      const compressed=file[0]===31 && file[1]===139
      check(compressed===key.endsWith('.gz'),'sink_encoding')
      const body=compressed ? gunzipSync(file,{maxOutputLength:r.fixed.maxFileBytes}):file
      for(const line of decoder.decode(body).replace(/\n$/,'').split('\n')) {
        const item=JSON.parse(line)
        for(const envelope of Array.isArray(item)?item:[item]) {
          same(Object.keys(envelope),['payload'],'sink_envelope')
          const raw=envelope.payload
          check(typeof raw==='string','sink_envelope')
          const row=JSON.parse(raw)
          const entry=logs.get(row.owner)?.[Number(row.seq)-1]
          // The corresponding canonical row, receipt and digest chain have
          // already been reconstructed independently by journal().
          check(entry && entry.raw===raw,'sink_position')
          if(r.fixed.version===3 && entry.seen===seen) check(entry.seenUTC===seenUTC,'sink_utc')
          entry.first=Math.min(entry.first,seen)
          positions++
        }
      }
    } catch(error) {
      if(error instanceof Invalid) throw error
      throw new Invalid('sink_encoding')
    }
    check(positions>before,'sink_empty')
  }
  check(!names.size,'sink_inventory')
  for(const log of logs.values()) for(const e of log) check(e.first===e.seen,'sink_coverage')
  const {archiveBytes,archiveReads,duplicates}=r.meters
  check(charged===archiveBytes && charged<=r.fixed.maxArchiveBytes && reads===archiveReads &&
    natural(duplicates) && positions===r.verified+duplicates,'sink_counters')
  return {objects:hashes.length,bytes,duplicates,reads,charged,hashesSha256:hash(hashes)}
}

function fingerprint(rows:(Doc|Edge)[]) { return hash(rows.map(canonical).sort()) }

function countAt(times:number[],at:number) {
  let lo=0,hi=times.length
  while(lo<hi) {
    const mid=(lo+hi)>>>1
    if(times[mid]<=at) lo=mid+1
    else hi=mid
  }
  return lo
}

// Separate from the independent sink observer. A managed publication invokes
// /inventory once, or twice when intake repairs gaps. A journal-only poll
// must never invoke it. The fault may fire after either kind of publication.
type ArchiveReport=Pick<Report,'revision'|'variant'|'id'|'inventory'|'rate'|'seconds'|'stalls'|
  'observerProcessCpuMicros'|'cuts'|'startedAt'|'evidenceBytes'|'transport'> & {
  fixed:Pick<Report['fixed'],'format'|'version'|'intervalMs'|'owners'|'projectors'|'maxOffered'|'maxCalls'|
    'maxArchiveBytes'|'maxEvidenceBytes'|'maxFileBytes'|'maxInflight'|'recoveryHours'|'ramp'|'maxClockDriftMs'>
  meters:Pick<Report['meters'],'calls'|'archiveBytes'|'maxInFlight'|'segmentReads'|'segmentReadBytes'|'polls'|
    'jointPolls'|'journalPolls'|'repairAttempts'|'archiveLists'|'sessions'|'receiptPolls'|'watchdogPolls'|
    'hints'|'mergedHints'|'status'|'maxAuditDelayMs'>
}
function archiveProfile(r:ArchiveReport) {
  const rev=r.revision
  check(typeof rev==='object','revision')
  if(!r.inventory && !r.variant.includes('-lanes') && !r.id.includes('-lanes') &&
    !['archiveMode','archiveLanes','archiveHandles','archiveBinding','archivePool','archiveLane','archiveStats','profile']
      .some(k=>Object.hasOwn(rev,k))) return
  const mode=rev.archiveMode,lanes=Number(rev.archiveLanes)
  const journal=mode==='lanes-only' || lanes>1
  const label=(journal?'checkpoint-one-session-receipt-journal-overlap':'checkpoint')+'-lanes'+lanes
  const prefix=label+'-1-1-'+r.rate+'-'+r.seconds+'-'
  check(r.inventory && r.fixed.format==='local' && r.fixed.version===3 && r.fixed.intervalMs===1000 &&
    r.fixed.owners===1 && r.fixed.projectors===1 && [1,2].includes(r.rate) && [30,120,3600].includes(r.seconds) &&
    (mode==='lanes' || mode==='lanes-only' || mode==='lanes4') &&
    (lanes===1 || lanes===(mode==='lanes4'?4:2)) && String(lanes)===rev.archiveLanes &&
    rev.archiveHandles==='8192' && r.variant===label && r.id.startsWith(prefix) &&
    /^[0-9]{13}$/.test(r.id.slice(prefix.length)),'archive_profile')
  const {fixed:f,meters:m}=r
  check(r.transport==='local' && f.maxOffered===100_000 && f.maxCalls===500_000 &&
    f.maxArchiveBytes===(512<<20) && f.maxEvidenceBytes===(1<<30) && f.maxFileBytes===(16<<20) &&
    f.maxInflight===256 && f.recoveryHours===24 && r.evidenceBytes<=f.maxEvidenceBytes &&
    natural(m.calls) && m.calls<=f.maxCalls && natural(m.archiveBytes) && m.archiveBytes<=f.maxArchiveBytes &&
    natural(m.maxInFlight) && m.maxInFlight<=f.maxInflight && m.segmentReads===0 && m.segmentReadBytes===0,
    'archive_limits')
  same(f.ramp,[1,2,5,10,20,50,100,200,500,1000],'archive_ramp')
  const files=['driver','sustained','runner','client','trigger','audit','archive','local','pair','witness',
    'service','profile','archiveStats','archivePool','archiveLane']
  check(files.every(k=>hex.test(rev[k])) && (!r.stalls || rev.stallWitness===rev.witness),'archive_sources')
  const bindingSha256=hash([mode,label,lanes,8192,rev.dotdo,rev.primitives,rev.bundle,...files.sort().map(k=>[k,rev[k]])])
  check(bindingSha256===rev.archiveBinding,'archive_binding')
  return {mode,lanes,journal,bindingSha256}
}

export function archiveVerifier(db:DatabaseSync,r:ArchiveReport,clock:Pick<NonNullable<Clock>,'bindScan'>|undefined) {
  const profile=archiveProfile(r)
  if(!profile) return
  check(r.inventory && clock,'archive_profile')
  const {mono,stats}=r.inventory,{lanes,journal}=profile
  const wall=Date.parse(r.startedAt)
  const nonnegative=(x:number)=>Number.isFinite(x) && x>=0
  check(nonnegative(mono) && stats.lanes===lanes && stats.handles===8192,'archive_mode')
  const bins=Array.from({length:lanes},()=>({seen:[] as number[],prefix:[0],files:0,bytes:0}))
  for(const row of db.prepare('SELECT hash,bytes,seen FROM objects ORDER BY seen').iterate()) {
    const bucket=bins[Math.floor(parseInt(String(row.hash)[0],16)*lanes/16)]
    bucket.seen.push(Number(row.seen))
    bucket.prefix.push(bucket.prefix.at(-1)!+Number(row.bytes))
  }
  const perLane=bins.map(()=>({files:0,bytes:0}))
  let joint=0,journalOnly=0,empty=0,files=0,bytes=0,totalMs=0,maxMs=0,rescans=0
  const elapsed:number[]=[]
  const verify=(sweep:{decision:number,completed:number,scans:ArchiveScan[]},
    began:number,deadline:number,lastConfirmed:number,repair:boolean,phase:'warmup'|'poll'|'drain')=>{
    check(sweep && nonnegative(sweep.decision) && nonnegative(sweep.completed) &&
      began<=sweep.decision && sweep.decision<=sweep.completed &&
      sweep.completed<=deadline && Array.isArray(sweep.scans),'archive_timing')
    const poll=journal && phase==='poll'
    const managed=!poll || repair || sweep.decision-lastConfirmed>=1800
    if(poll) { if(managed) joint++; else journalOnly++ }
    const n=sweep.scans.length
    check(managed ? n===1 || n===2 && phase!=='warmup' : n===0,'archive_cadence')
    if(n===2) rescans++
    let previous=sweep.decision
    for(const scan of sweep.scans) {
      // The host aborts at the deadline. Use the entire monotonic interval
      // including queue time, with no allowance for UTC rounding.
      check(nonnegative(scan.elapsedMs) && scan.elapsedMs<25_000,'archive_deadline')
      const start=wall+(scan.startPerfMs-mono),end=wall+(scan.endPerfMs-mono)
      check(nonnegative(scan.startPerfMs) && nonnegative(scan.endPerfMs) &&
        previous<=start && start<=end && end<=sweep.completed &&
        scan.elapsedMs===scan.endPerfMs-scan.startPerfMs &&
        Math.abs(scan.endUTC-scan.startUTC-scan.elapsedMs)<=r.fixed.maxClockDriftMs,'archive_timing')
      clock.bindScan(start,scan.startUTC)
      clock.bindScan(end,scan.endUTC)
      previous=end
      check(scan.ok===true && scan.ordinal===elapsed.length+1 && scan.files<=8192 &&
        (phase!=='warmup' || scan.files===0) && scan.perLane.length===lanes,'archive_completion')
      let size=0,count=0
      for(const [i,b] of bins.entries()) {
        const unit=scan.perLane[i],lower=countAt(b.seen,start)
        // Everything observed before this scan must exist. New objects can
        // arrive before the independent observer captures the next cut.
        check(natural(unit.files) && natural(unit.bytes) && unit.files>=Math.max(lower,b.files) &&
          unit.bytes>=Math.max(b.prefix[lower]+unit.files-lower,b.bytes+unit.files-b.files) && unit.files<=b.seen.length &&
          unit.bytes<=b.prefix.at(-1)! && (unit.files===b.files)===(unit.bytes===b.bytes) &&
          (unit.files!==lower || unit.bytes===b.prefix[lower]),'archive_files')
        b.files=unit.files
        b.bytes=unit.bytes
        perLane[i].files+=unit.files
        perLane[i].bytes+=unit.bytes
        count+=unit.files
        size+=unit.bytes
      }
      check(scan.files===count && scan.bytes===size,'archive_totals')
      files+=count
      bytes+=size
      if(!count) empty++
      totalMs+=scan.elapsedMs
      maxMs=Math.max(maxMs,scan.elapsedMs)
      elapsed.push(scan.elapsedMs)
    }
    return managed
  }
  const captured=(at:number)=>{
    for(const b of bins) {
      const upper=countAt(b.seen,at)
      check(b.files<=upper && b.bytes<=b.prefix[upper] &&
        (b.files!==upper || b.bytes===b.prefix[upper]),'archive_capture')
    }
  }
  const finish=()=>{
    const {peakReserved,peakQueue,poolStarts,poolRestarts,queueMs,listMs,hashMs,statMs,processCpuMicros,peakRssBytes}=stats
    const n=elapsed.length,m=r.meters
    check(n>empty && n===m.polls-journalOnly+rescans && joint===m.jointPolls && journalOnly===m.journalPolls &&
      m.repairAttempts===m.polls-1 && m.archiveLists===r.cuts+2 && m.sessions===(journal?r.cuts:0) &&
      (journal || !m.receiptPolls && !m.watchdogPolls && !m.hints && !m.mergedHints && m.status===2 &&
        m.maxAuditDelayMs===0),'archive_counters')
    check(stats.attempts===n && stats.completed===n && stats.hashBarriers===n && stats.statBarriers===n &&
      stats.empty===empty && stats.inlineCompleted===(lanes===1?n:0) && stats.parallelCompleted===(lanes>1?n:0) &&
      [stats.failures,stats.timeouts,stats.cancelled,stats.rejected,stats.incomplete].every(x=>x===0),'archive_barriers')
    check(stats.files===files && stats.bytes===bytes && stats.totalMs===totalMs &&
      stats.maxMs===maxMs && queueMs+listMs+hashMs+statMs<=totalMs+.002,'archive_totals')
    same(perLane,stats.perLane,'archive_groups')
    check([peakReserved,poolStarts,poolRestarts,peakRssBytes].every(natural) && peakReserved<=8192 &&
      peakQueue===1 && (lanes===1 ? !poolStarts && !poolRestarts :
        poolStarts===poolRestarts+1 && poolStarts<=n && peakReserved===8192) &&
      [queueMs,listMs,hashMs,statMs,processCpuMicros].every(nonnegative) && peakRssBytes>0 &&
      processCpuMicros<=r.observerProcessCpuMicros.user+r.observerProcessCpuMicros.system+2*n,'archive_budget')
    return {mode:profile.mode,bindingSha256:profile.bindingSha256,lanes,handles:8192,attempts:n,completed:n,
      inlineCompleted:stats.inlineCompleted,parallelCompleted:stats.parallelCompleted,
      failures:0,timeouts:0,cancelled:0,rejected:0,incomplete:0,
      hashBarriers:n,statBarriers:n,empty,files,bytes,perLane,joint,journalOnly,rescans,peakReserved,peakQueue,
      poolStarts,poolRestarts,queueMs,listMs,hashMs,statMs,processCpuMicros,peakRssBytes,totalMs,elapsedMs:summary(elapsed)}
  }
  return {verify,captured,finish}
}

function verifyCuts(db:DatabaseSync,r:Report,start:number,j:ReturnType<typeof journal>) {
  const {logs,submitted,received,point,scope}=j
  const inventory=archiveVerifier(db,r,j.clock)
  const docs=new Map<string,Doc>(),edges=new Map<string,Edge>()
  const cursors=new Map<string,number>()
  const midpoint=start+r.seconds*500
  const offerEnd=start+r.offerMs
  const quarters=[[] as number[],[] as number[]]
  let fault:number|null=null, recovery:number|null=null, advancingAfterFault=0
  let count=0,audited=0,maintenance=0,projections=0,waits=0,lag=0,pages=0,tail=0,maxTail=0
  let final=false,lastAt=start,fill:number|null=null,previous:Cut|undefined
  let meter:ProjectionMeter|undefined,projectionAt=0
  let bytes=0,reads=0
  const every=r.fixed.format==='pipeline' && r.variant==='compact' && !!hostedCadence(r)
  let managedDue=false,managedPolls=0,repairAttempts=0
  const localJournal=r.fixed.format==='local' && r.variant.split('-').includes('journal')
  let confirmations=0,lastConfirmed=start,maxDelay=0
  const seen=r.fixed.format==='pipeline'
    ? db.prepare('SELECT seen FROM objects ORDER BY seen').all().map(row=>Number(row.seen)) : []
  const events=db.prepare("SELECT at,kind,value FROM events WHERE kind NOT IN ('configuration','result') ORDER BY rowid")
  for(const event of events.iterate()) {
    const at=Number(event.at)
    const data=JSON.parse(String(event.value))
    check(inventory || data.sweep===undefined,'archive_profile')
    if(event.kind==='projection') {
      check(!meter && data.complete && data.source.owners===logs.size &&
        data.dispatches===data.partitions.length,'publication')
      same(data.scope,scope,'projection_scope')
      projections++
      if(projections===1) {
        check(data.source.accepted===0 && at<=start,'warmup')
        projectionAt=at
        continue
      }
      meter=data
      projectionAt=at
      continue
    }
    if(event.kind==='offer') {
      check(projections===1 && at>=start && data.start===start,'offer')
      inventory?.verify(data.sweep,Date.parse(r.startedAt),projectionAt,start,false,'warmup')
      continue
    }
    check(!final && data.began>=lastAt && data.began<=at,'event_order')
    // Every eligible advance is managed in the new protocol.
    // Legacy windows request it once on observing new sink bytes.
    // Interrupted advances and final syncs bypass the managed override.
    const repair=fault!==null && recovery===null
    const drain=event.kind!=='interruption' && data.final
    const inject=!drain && fault===null && data.began>=midpoint
    if(inventory) {
      const until=event.kind==='cut' ? projectionAt : event.kind==='interruption' ? r.interrupted! : at
      const managed=inventory.verify(data.sweep,data.began,until,lastConfirmed,repair,drain?'drain':'poll')
      check(!!data.confirmation===(event.kind==='cut' && localJournal && managed),'archive_confirmation')
      if(event.kind==='cut') inventory.captured(at)
    }
    if(drain || repair) repairAttempts++
    if((every || managedDue) && !drain && !inject) {
      managedPolls++
      if(event.kind==='cut') managedDue=false
    }
    if(event.kind==='cut' && r.variant==='compact' && countAt(seen,at)>countAt(seen,lastAt)) managedDue=true
    lastAt=at
    if(event.kind==='sink-lag') {waits++; continue}
    if(event.kind==='interruption') {
      check(fault===null && !meter && r.interrupted!==null && data.began>=midpoint &&
        r.interrupted>=data.began && r.interrupted<=at && at<offerEnd &&
        (!previous || previous.target.commit===data.previous) &&
        data.accepted<=countAt(received,at) && data.offered<=countAt(submitted,at),'interruption')
      j.clock?.expectIn(r.interrupted,at)
      fault=r.interrupted
      continue
    }
    check(event.kind==='cut' && meter,'cut_event')
    const c:Cut=data
    const observedUTC=j.clock?.take(c.observed,data.observedUTC)??c.observed
    j.clock?.expectIn(c.published,c.observed,r.meters.sessions?0:5)
    j.clock?.expectIn(c.observed,at)
    if (localJournal && (data.confirmation || c.final)) {
      const proof=data.confirmation
      check(proof && Array.isArray(proof.heads) && proof.at>=c.observed && proof.at<=at,
        'managed_confirmation_clock')
      const roster=(v:Head[])=>[...v].sort((a,b)=>a.owner.localeCompare(b.owner))
      same(roster(proof.heads),roster(c.target.heads),'managed_confirmation')
      maxDelay=Math.max(maxDelay,proof.at-lastConfirmed)
      lastConfirmed=c.began
      confirmations++
    }
    check(c.began<=projectionAt && projectionAt<=c.published && c.published<=c.observed &&
      c.observed<=at && hex.test(c.target.commit) && c.offered<=countAt(submitted,at) &&
      c.accepted<=countAt(received,at),'cut_clock')
    same(c.target.scope,scope,'cut_scope')
    same(c.target.heads.map(h=>h.owner).sort(),[...logs.keys()].sort(),'cut_roster')
    const before=audited
    for(const h of c.target.heads) {
      const rows=logs.get(h.owner)!
      const n=Number(h.seq), from=cursors.get(h.owner)??0
      check(natural(n) && String(n)===h.seq && n>=from && n<=rows.length,'cut_sequence')
      pages+=Math.ceil((n-from)/100)
      for(let i=from;i<n;i++) {
        const e=rows[i]
        check(e.query===c.observed && e.queryUTC===observedUTC,'first_visible_timestamp')
        const {row}=e
        const {id,type,deleted,data,content,h:contentHash}=row
        const common={...head(row),type,id}
        docs.set(id,{...common,deleted,data,content,h:contentHash})
        for(const delta of row.rels) edges.set(id+'/'+delta.ref,{...common,...delta})
        if(fault!==null && (j.clock?e.sent:row.ts)>=fault) advancingAfterFault++
      }
      if(n) same(h,head(rows[n-1].row),'cut_digest')
      else {
        same(h,{...scope,owner:h.owner,obj:h.obj,seq:'0',digest:zero,gen:1,epoch:1},'empty_owner')
        check(hex.test(h.obj) && (!rows.length || rows[0].row.obj===h.obj),'empty_owner')
      }
      cursors.set(h.owner,n)
      audited+=n-from
    }
    const documents=[...docs.values()], links=[...edges.values()]
    const expected=[documents,links,links,links.filter(e=>!e.deleted && e.ref===hot),
      documents.filter(d=>!d.deleted && JSON.parse(d.data).tier===1),
      documents.filter(d=>!d.deleted && d.id===point)].map(fingerprint)
    same(c.proof,expected,'query_proof')
    check(c.stats.length===6 && c.stats.every(s=>natural(s.bytes)&&natural(s.reads)&&natural(s.pendingFiles)),'query_counters')
    for(const s of c.stats) {reads+=s.reads;bytes+=s.bytes}
    tail=Math.max(...c.stats.map(s=>s.pendingFiles))
    maxTail=Math.max(tail,maxTail)
    const delta=audited-before
    const compact=c.final || repair || (count+1)%4===0
    check(c.delta===delta && c.audited===audited && meter.source.accepted===delta &&
      c.repairing===repair && c.compact===compact && c.reverse===(compact || (count+1)%3!==0) &&
      (!compact || meter.headCommitted) && (meter.headCommitted || !delta),'maintenance')
    check(natural(c.pending) && c.pending+audited===countAt(submitted,c.published),'pending_count')
    lag=Math.max(lag,c.pending)
    const fraction=(c.published-start)/(r.seconds*1000)
    if(!c.final && fraction>=.10 && fraction<.35) quarters[0].push(c.pending)
    if(!c.final && fraction>=.65 && fraction<.90) quarters[1].push(c.pending)
    if(delta) fill??=c.observed-start
    if(repair && !c.final && delta>0 && c.accepted>countAt(received,fault!)) recovery=c.observed
    if(compact) maintenance++
    count++
    final=c.final
    previous=c
    meter=undefined
  }
  check(previous && final && previous.began>=offerEnd && !meter && projections===count+1 &&
    count===r.cuts && audited===r.verified && fill===r.fillMs,'final_cut')
  j.clock?.finish(lastAt)
  const m=r.meters
  if (localJournal) {
    check(confirmations>0 && m.status===(2+confirmations)*r.fixed.owners &&
      m.jointPolls+m.journalPolls===m.polls-2 && near(m.maxAuditDelayMs,maxDelay) &&
      m.jointPolls>=confirmations-1 && m.jointPolls<=confirmations,'managed_counters')
  }
  if (r.fixed.format==='local' && r.variant.split('-').includes('receipt')) {
    check(m.hints===r.accepted && m.receiptPolls+m.watchdogPolls===m.polls-2 &&
      m.mergedHints<=m.hints && m.receiptPolls<=m.hints,'trigger_counters')
  }
  check(maintenance===m.compactions && pages===m.historyPages && lag===m.maxPending &&
    m.polls===projections+waits+Number(fault!==null) && m.waits===waits &&
    m.query===6*count+3+Number(fault!==null) && m.queryReads>=reads && m.queryBytes>=bytes &&
    m.lastReverseTail===tail && m.maxReverseTail>=maxTail,'cut_counters')
  const averages=quarters.map(v=>v.length?v.reduce((a,b)=>a+b)/v.length:null)
  same(averages,r.averages,'backlog_windows')
  check(fault===r.interrupted && recovery===r.recovered && r.recoveredUnderLoad===
    (recovery!==null && recovery<offerEnd),'recovery')
  return {final:previous,proofs:count*6,reads,bytes,maintenance,averages,tail,managedPolls,repairAttempts,
    ...(inventory && {archiveInventory:inventory.finish()}),
    resumedUnderLoad:r.recoveredUnderLoad,interrupted:fault!==null,
    recoveryMs:recovery!==null ? recovery-fault! : null,postFaultRows:advancingAfterFault}
}

// Emulate only the exact single-part R2 interface used by the projection.
// ETags reproduce the local service's metadata, SHA-256 authenticates bytes.
// This isolated replay does not bind ports, write files or read a live bucket.
function memoryBucket():Bucket {
  const files=new Map<string,{data:ArrayBuffer,etag:string}>()
  return {
    async get(name,options?:Parameters<Bucket['get']>[1]) {
      const file=files.get(name)
      if(!file) return null
      const {data,etag}=file
      if(options) check('etagMatches' in options.onlyIf && options.onlyIf.etagMatches===etag,'replay_etag')
      const range=options?.range
      const body=range?data.slice(range.offset,range.offset+range.length):data
      return {etag,size:data.byteLength,range,arrayBuffer:async()=>body,text:async()=>new TextDecoder().decode(body)}
    },
    async put(name,bytes,{onlyIf,sha256}) {
      const old=files.get(name)
      if ('etagMatches' in onlyIf ? old?.etag!==onlyIf.etagMatches : !!old) return null
      const data=typeof bytes==='string'?new TextEncoder().encode(bytes).buffer:bytes
      if(sha256) check(sha(new Uint8Array(data))===sha256,'replay_write')
      const etag=createHash('md5').update(new Uint8Array(data)).digest('hex')
      files.set(name,{data,etag})
      return {etag,size:data.byteLength}
    }
  }
}

async function replay(r:Report,j:ReturnType<typeof journal>,final:Cut) {
  const {scope}=j
  const saved=r.replay
  check(saved && saved.count===r.verified && saved.publications===Math.floor(r.verified/512)+1 &&
    hex.test(saved.pin.commit) && saved.bytes>0 && saved.writes.putAttempts>0,'replay_metadata')
  same(saved.pin.scope,scope,'replay_scope')
  same(saved.pin.heads,final.target.heads,'replay_vector')
  // This is the only runtime code under test. Expected results above were
  // reconstructed from the command schedule and retained evidence first.
  const {Projection}=await import('../src/projection/index.ts')
  const writes={reads:0,bytes:0,putAttempts:0,putBytes:0}
  const index=new Projection(memoryBucket(),{onProjection:({coordinator})=>{
    for(const k of Object.keys(writes) as (keyof typeof writes)[]) writes[k]+=coordinator[k]
  }})
  const heads=new Map(final.target.heads.map(h=>[h.owner,{...h,seq:'0',digest:zero}]))
  let batch:Version[]=[],publications=0
  async function flush(last=false) {
    publications++
    await index.publish(scope,[...heads.values()],batch,{compact:last || publications%4===0,reverse:last})
    batch=[]
  }
  for(const owner of [...j.logs.keys()].sort()) {
    for(const {row} of j.logs.get(owner)!) {
      heads.set(owner,head(row))
      batch.push(row)
      if(batch.length===512) await flush()
    }
  }
  await flush(true)
  const pin=await index.pin(scope)
  same(pin,saved.pin,'replay_commit')
  const queries:Query[]=[{kind:'where',where:{},includeDeleted:true},
    {kind:'outgoing',includeDeleted:true},{kind:'incoming',includeDeleted:true},
    {kind:'incoming',target:hot},{kind:'where',where:{tier:1}},{kind:'point',id:j.point}]
  let bytes=0
  for(const [n,q] of queries.entries()) {
    const answer=await index.query([scope],q,{asOf:[pin.commit]})
    bytes+=answer.stats.bytes
    same(answer.pins,[pin],'replay_pin')
    check(fingerprint(answer.rows)===final.proof[n],'replay_rows')
  }
  same(writes,saved.writes,'replay_writes')
  check(bytes===saved.bytes,'replay_reads')
  return {positions:saved.count,publications,queries:queries.length,matchingCommit:true,writes,bytes}
}

// Only numeric counters are safe to include from a private transport log.
// Incomplete windows may stop on any call, including a final upstream error.
function hostedCounters(r:Report) {
  const {requests,mutations,bytes,queryReads,queryBytes,retries,mutationRetries,denials,applicationErrors,
    transportErrors,managedPolls}=r.http as HostedHttp
  const http={requests,mutations,bytes,queryReads,queryBytes,retries,mutationRetries,denials,applicationErrors,
    transportErrors,managedPolls}
  check(Object.values(http).every(natural) && retries<=transportErrors && mutationRetries<=retries &&
    mutations<=requests && denials+applicationErrors+retries<=requests,'transport_counters')
  return http
}
function hostedChecks(r:Report,v:ReturnType<typeof verifyCuts>) {
  const {fixed:f,meters:m}=r
  const h=hostedCounters(r)
  const long=r.seconds===3600
  check(h.requests<=f.maxCalls && m.calls<=f.maxCalls && h.mutations<=(long?4320:180) &&
    h.bytes>0 && h.bytes<=((long?24:4)<<20) && h.queryReads<=(long?60000:4000),'hosted_budget')
  check(h.retries===h.transportErrors && h.retries<=2*(h.requests-h.retries) &&
    h.mutations===m.attempts+h.mutationRetries && h.mutationRetries<=2*m.attempts &&
    h.retries-h.mutationRetries<=2*(h.requests-h.retries-m.attempts) &&
    h.queryReads===m.queryReads && h.queryBytes===m.queryBytes && h.managedPolls===v.managedPolls,
    'transport_counters')
  check(m.sessions===(r.variant==='compact'?r.cuts:0) && natural(m.sessionHits) && (m.sessions || !m.sessionHits) &&
    m.archiveLists===r.cuts+2 && m.archiveReads+m.archiveLists<=(long?1200:720) &&
    m.segmentReads===0 && m.segmentReadBytes===0 &&
    m.status===2 && m.repairAttempts===v.repairAttempts,'hosted_counters')
  const sql=r.sql as ReturnType<typeof summarizeTrial>
  const {usage,issues}=sql
  check(sql.owners===1 && Array.isArray(issues) && sql.complete===(issues.length===0) &&
    (usage===null)===issues.includes('owner_restarted'),'hosted_telemetry')
  if(usage!==null) {
    check([usage.attempts,usage.failures,usage.commits,usage.replays,usage.historyReads,usage.historyRows].every(natural) &&
      usage.commits===r.verified && usage.attempts>=m.attempts && usage.attempts<=h.mutations &&
      usage.attempts===usage.commits+usage.failures+usage.replays && usage.replays>=m.retries &&
      usage.historyReads>=m.historyPages && usage.historyRows>=r.verified,'owner_counters')
  }
  return h.retries
}

const phases=new Set(['warmup','mutation','offer','consumer','drain','debt','sink recheck','replay',
  'failure audit','audit age','generator','clock','interruption','freshness','observer','window','backlog'])
function checks(r:Report,v:ReturnType<typeof verifyCuts>) {
  const {fixed:f,meters:m,seconds}=r
  const [early,late]=v.averages
  const stable=seconds<3600 || (early!==null && late!==null &&
    late<=early+Math.max(1,r.rate*f.intervalMs/1000))
  const backlog=stable && (m.maxAuditDelayMs??0)<=f.pendingBudgetMs && r.finalPending===0 && v.tail===0 && r.oldestPendingMs!==null &&
    r.oldestPendingMs<=f.pendingBudgetMs && v.maintenance>=2
  const generator=m.maxSchedulingLagMs>250 || m.maxQueuedMs>250 || r.failures.some(x=>x.stage==='offer')
  const observer=m.observerMisses>Math.max(1,.01*(r.cuts+m.missedTicks))
  const clock=m.maxClockDriftMs>10 || m.maxClockSkewLowerBoundMs>5 || r.p99Ms===null || r.p99Ms<=0
  check(stable===r.stableTrend && backlog===r.backlogStable && generator===r.generatorLimited &&
    observer===r.observerLimited && clock===r.clockUncertain,'admission_flags')
  const reject=generator || observer || clock || !v.resumedUnderLoad || !v.postFaultRows ||
    !backlog || r.p99Ms!>f.p99BudgetMs || r.offered!==r.planned || !!r.failures.length ||
    (f.reserveSeconds>0 && r.activeMs>r.windowSeconds*1000)
  check(r.pass===!reject && !r.scored,'admission')
  const retries=f.format==='pipeline'?hostedChecks(r,v):0
  const sessions=m.sessions??0
  check((sessions===0 || sessions===r.cuts) && r.http.denials===2 &&
    r.http.applicationErrors===Number(v.interrupted)+m.waits &&
    r.http.requests-retries===m.calls-m.archiveReads-m.archiveLists+2*f.owners &&
    r.http.requests-retries===m.attempts+m.status+m.historyPages+m.polls+m.query-5*sessions+2*f.owners,
    'http_counters')
  check(r.sql.receipts===r.verified && r.sql.pendingBefore===0 && r.sql.pendingAfter===r.finalPending,'telemetry')
  check(r.drainMs!==null && r.verificationMs!==null && r.drainMs>=0 && r.verificationMs>=0 &&
    (!r.pass || r.offerMs>=seconds*1000-2) && near(r.activeMs,r.warmupMs+r.offerMs+r.drainMs+r.verificationMs) &&
    r.elapsedMs>=r.activeMs && (!r.pass || r.elapsedMs>=r.windowSeconds*1000-2) &&
    r.observedVerifiedPerSecond===r.verified*1000/r.elapsedMs,'window_timing')
}

function single(db:DatabaseSync,kind:string) {
  const rows=db.prepare('SELECT value FROM events WHERE kind=?').all(kind)
  check(rows.length===1 && typeof rows[0].value==='string','missing_event')
  return JSON.parse(rows[0].value)
}

async function verify(db:DatabaseSync,r:Report,source:string,dir:string) {
  const scope=scopeOf(r)
  check(db.prepare('PRAGMA quick_check').get()?.quick_check==='ok','sqlite_integrity')
  const result=single(db,'result')
  const {sha256,evidenceBytes,http,sql,storage,environment,...report}=r as Report & {storage:unknown,environment:string}
  same({...result,evidencePath:'evidence.sqlite'},report,'result_event')
  const {id,revision,campaignId,variant,rate,fixed}=r
  same(single(db,'configuration'),{id,revision,campaignId,variant,rate,scope,fixed},'configuration')
  check(typeof revision==='object' && ['dotdo','primitives'].every(k=>/^[a-f0-9]{40}$/.test(revision[k])) &&
    ['bundle','sustained','driver'].every(k=>hex.test(revision[k])),'revision')
  workload(r)
  if(!r.exact) archiveProfile(r)
  check((revision.stallWitness!==undefined)===(r.stalls!==undefined) &&
    (r.maxDispatchQueueMs!==undefined)===(r.stalls!==undefined),'diagnostic_revision')
  if(r.stalls) {
    const {schema,unfinished,phases:p}=r.stalls
    check(hex.test(revision.stallWitness) && schema===1 && unfinished===0 &&
      p.sample?.count===r.meters.clockSamples,'diagnostic_witness')
    if(r.exact) {
      check(p.arrival?.count===r.offered && p.send?.count===r.offered &&
        p.receipt?.count===r.accepted && (p.retry?.count??0)===r.meters.retries &&
        p.attempt?.count===r.meters.attempts && p.query?.count===r.cuts &&
        p.history?.count===r.cuts && p.capture?.count===r.cuts,'diagnostic_counts')
      const d=db.prepare('SELECT count(*) n, max(at-submitted) queue, min(at-sent) pre, min(received-at) post '+
        'FROM arrivals JOIN dispatch USING(idx)').get()!
      check(d.n===r.accepted && typeof d.pre==='number' && d.pre>=0 && typeof d.post==='number' && d.post>=0 &&
        typeof d.queue==='number' && d.queue===r.maxDispatchQueueMs &&
        (d.queue<=fixed.maxSchedulingLagMs || r.failures.some(f=>f.stage==='offer')),'dispatch_timing')
    }
  }
  const hosted=fixed.format==='pipeline'
  const cadenceSha256=hosted?hostedCadence(r):undefined
  const common={...(hosted && {http:hostedCounters(r),runnerSha256:revision.runner}),
    ...(cadenceSha256 && {cadenceSha256}),
    ...(r.stalls && {stallWitnessSha256:revision.stallWitness,maxDispatchQueueMs:r.maxDispatchQueueMs}),
    evidenceSha256:sha256,resultSha256:source,evidenceBytes,workloadHash:r.workloadHash,
    bundleSha256:revision.bundle,driverSha256:revision.driver,sustainedSha256:revision.sustained,
    owners:fixed.owners,projectors:fixed.projectors,offeredRate:rate,seconds:r.seconds,planned:r.planned,
    failures:r.failures.map(f=>phases.has(f.stage)?f.stage:'unclassified'),scored:false}
  if(!r.exact) {
    check(!r.pass && r.verified===0 && r.failures.length>0,'unverified_admission')
    const a=db.prepare('SELECT count(*) offers,count(receipt) receipts FROM arrivals').get()!
    const s=db.prepare('SELECT count(idx) logged,count(raw) sink FROM journal').get()!
    check(a.offers===r.offered && a.receipts===r.accepted,'rejected_counts')
    return {...common,status:'rejected' as const,pass:false,exact:false,verified:0,offered:r.offered,
      accepted:r.accepted,sourceRows:s.logged,sinkRows:s.sink,partial:true}
  }
  const {start}=single(db,'offer')
  check(near(start,Date.parse(r.startedAt)+r.warmupMs),'start_clock')
  const j=journal(db,r,start)
  const sink=hosted?hostedArchive(dir,db,r,j.logs,j.clock):archive(db,r,j.logs,j.clock)
  const v=verifyCuts(db,r,start,j)
  checks(r,v)
  const rebuilt=await replay(r,j,v.final)
  if(hosted) same(hostedArchive(dir,db,r,j.logs),sink,'changed_evidence')
  const {final,managedPolls,repairAttempts,...cuts}=v
  return {...common,status:r.pass?'verified' as const:'rejected' as const,pass:r.pass,exact:true,
    verified:r.verified,offered:r.offered,accepted:r.accepted,attempts:j.attempts,partial:false,
    p99Ms:r.p99Ms,oldestPendingMs:r.oldestPendingMs,timings:j.timings,elapsedMs:r.elapsedMs,
    fillMs:r.fillMs,drainMs:r.drainMs,warmupMs:r.warmupMs,offerMs:r.offerMs,verificationMs:r.verificationMs,
    observedVerifiedPerSecond:r.observedVerifiedPerSecond,backlogStable:r.backlogStable,
    maxClockSkewLowerBoundMs:r.meters.maxClockSkewLowerBoundMs,maxClockDriftMs:r.meters.maxClockDriftMs,
    ...(j.clock && {clock:fixed.clock,clockSamples:j.clock.count,maxEpochDriftMs:j.clock.epoch,
      maxAdjacentDriftMs:j.clock.adjacent,maxSpanDriftMs:j.span}),
    sqlComplete:r.sql.complete,denials:r.http.denials,sessionCuts:r.meters.sessions??0,
    cuts:r.cuts,...cuts,sink,replay:rebuilt}
}

async function fileHash(path:string) {
  const hash=createHash('sha256')
  for await(const data of createReadStream(path)) hash.update(data)
  return hash.digest('hex')
}

export async function auditWindow(dir:string) {
  const file=join(dir,'evidence.sqlite'), report=join(dir,'result.json')
  const active=()=>existsSync(join(dir,'result.pending')) || ['-shm','-wal','-journal'].some(s=>existsSync(file+s))
  if (!existsSync(report) || active()) return {status:'unfinished' as const,pass:false,exact:false,scored:false}
  try {
    check(statSync(report).size<=4<<20,'report_size')
    const source=readFileSync(report)
    const r:Report=JSON.parse(source.toString('utf8'))
    if(r.inventory) check(!existsSync(join(dir,'state')),'archive_cleanup')
    check(r.evidencePath==='evidence.sqlite' && statSync(file).size===r.evidenceBytes &&
      r.evidenceBytes<=1<<30 && await fileHash(file)===r.sha256,'database_hash')
    check(!active(),'active_database')
    const db=new DatabaseSync(pathToFileURL(file).href+'?immutable=1&mode=ro',{readOnly:true})
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY')
      const summary=await verify(db,r,sha(source),dir)
      check(!active() && await fileHash(file)===r.sha256 && sha(readFileSync(report))===sha(source),'changed_evidence')
      return summary
    } finally { db.close() }
  } catch (error) {
    // Never include exception messages, SQLite values, identities or paths.
    return {status:'invalid' as const,pass:false,exact:false,scored:false,
      problem:error instanceof Invalid?error.message:'unreadable_evidence'}
  }
}

if(import.meta.main) {
  const paths=process.argv.slice(2)
  if(!paths.length) {console.error('Usage: node bench/audit-window.ts <window-directory> [...]');process.exitCode=2}
  for(const path of paths) {
    const result=await auditWindow(path)
    console.log(JSON.stringify(result))
    if(!result.pass) process.exitCode=1
  }
}
