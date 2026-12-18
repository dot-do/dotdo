// Diagnostic only for a compact hosted v3 hour aborted by one unanswered
// mutation before the midpoint. Never converts an abort into an admission.
import {createHash} from 'node:crypto'
import {createReadStream,existsSync,lstatSync,readFileSync,readdirSync} from 'node:fs'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {pathToFileURL} from 'node:url'
import {isDeepStrictEqual as same} from 'node:util'
import {gunzipSync} from 'node:zlib'
import type {Head,Version} from 'digital-objects/durable-contract'
import {auditFrontiers,verifyHttp,windowHttp,type HostedReport,type Sample} from '../preview/frontiers.ts'
import {admission} from '../preview/limits.ts'
import type {EndurancePilot} from '../preview/usage.ts'
import type {Bucket} from '../src/projection/files.ts'
import type {Doc,Edge,Query} from '../src/projection/model.ts'
import type {StallSummary} from './stall-witness.ts'

type Report=HostedReport & {
  replay:NonNullable<HostedReport['replay']>
  stalls:StallSummary & {phases:Required<Pick<StallSummary['phases'],'sample'|'attempt'|'receipt'|'retry'|'arrival'|'send'>>}
}
// The last offer has no matching dispatch, reply or journal row.
type Offer={
  idx:number,due:number,submitted:number,sent:number,sentUTC:number,attempts:number
  dispatch:number|null,received:number|null,receivedUTC:number|null,seq:number|null
  receipt:string|null,error:string|null,queryMs:number|null,queryUTC:number|null,seen:number|null,seenUTC:number|null
}
type JournalOffer=Offer & {raw:string,owner:string,commitMs:number,digest:string}
type Transport={statuses:unknown,timeouts:unknown,initialGets:number,terminalGets:number}
const scope={tenant:'synthetic',env:'preview',ns:'window.bench.example',branch:'main',variant:'control'}
const hot='https://schema.org.ai/Dataset',repo='https://github.com/vercel/next.js'
const sha=(v:string|Uint8Array)=>createHash('sha256').update(v).digest('hex')
const hash=(obj:unknown)=>sha(JSON.stringify(obj))
const hex=/^[a-f0-9]{64}$/
const nat=(n:unknown)=>typeof n==='number' && Number.isSafeInteger(n) && n>=0
class Rejected extends Error {}
function check(ok:unknown,code:string):asserts ok { if(!ok) throw new Rejected(code) }
function json<T=unknown>(path:string) {
  const st=lstatSync(path)
  check(st.isFile() && st.size<=(4<<20),'metadata_file')
  const raw=readFileSync(path)
  return {sha:sha(raw),data:JSON.parse(raw.toString()) as T}
}
async function sealed(path:string,r:Report) {
  const st=lstatSync(path)
  check(st.isFile() && st.size===r.evidenceBytes && st.size<=(512<<20) &&
    ['-wal','-shm','-journal'].every(s=>!existsSync(path+s)),'not_sealed')
  const h=createHash('sha256')
  for await(const b of createReadStream(path)) h.update(b)
  check(h.digest('hex')===r.sha256,'sqlite_digest')
}
function canonical(o:unknown):string {
  if(Array.isArray(o)) return '['+o.map(canonical).join(',')+']'
  if(o && typeof o==='object') return '{'+Object.keys(o).sort()
    .map(k=>JSON.stringify(k)+':'+canonical((o as Record<string,unknown>)[k])).join(',')+'}'
  return JSON.stringify(o)
}
const fingerprint=(rows:unknown[])=>hash(rows.map(canonical).sort())
function head({obj,seq,digest}:Version):Head {
  return {...scope,owner:'writer-0',gen:1,epoch:1,obj,seq,digest}
}

// Derive the expected command, complete canonical wire bytes and receipt
// independently of the generator. The single-flight diagnostic requires
// owner order to equal offer order, including every intentional retry.
function version(i:number,e:JournalOffer,previous?:Version):Version {
  const row:Version=JSON.parse(e.raw)
  const act='bench-'+String(i).padStart(6,'0'),id='post-'+String(i%4).padStart(6,'0')
  const step=Math.floor(i/4)%5,deleted=step===4?1:0
  const event=['create','update','update','update','delete'][step]
  const data=deleted?'':JSON.stringify({tier:i%2?'1':1,revision:i})
  const content=deleted?'':sha(act).repeat(6)
  const link=(ref:string,deleted=0)=>({verb:'about',ref,deleted})
  const rels=[[link(hot),link(repo)],[],[link(hot,1)],[link(hot)],[link(repo,1),link(hot,1)]][step]
  const intent={type:'Post',id,actor:'writer',act,key:act,step:0,event,...(deleted?{deleted}:{data,content,rels})}
  const {obj,ts}=row
  check(hex.test(obj) && (!previous || previous.obj===obj) && nat(ts) && ts===e.commitMs &&
    ts>=e.sentUTC-5 && ts<=e.receivedUTC!+5,'owner_time')
  const route={...scope,owner:'writer-0',obj,gen:1,epoch:1,seq:String(i+1)}
  const payload={...route,ts,schema:1,prev:previous?.digest??'0'.repeat(64),actor:'writer',session:'window',
    source:'digital-objects',act,step:0,type:'Post',id,event,deleted,data,content,rels,
    h:BigInt('0x'+hash([data,content]).slice(0,16)).toString()}
  const digest=sha(canonical(payload))
  check(e.owner===route.owner && e.seq===i+1 && e.digest===digest &&
    e.raw===canonical({...payload,digest}),'source_chain')
  check(same(JSON.parse(e.receipt!),{...route,act,key:act,step:0,digest,
    inputHash:sha(canonical(intent)),result:{type:'Post',id}}),'receipt')
  return row
}

function trace(db:DatabaseSync,r:Report) {
  const n=r.accepted,m=r.meters
  const single=(kind:string)=>{
    const records=db.prepare('SELECT value FROM events WHERE kind=?').all(kind)
    check(records.length===1,'event')
    return JSON.parse(String(records[0].value))
  }
  const {sha256,evidenceBytes,http,sql,environment,...run}=r
  const {id,revision,campaignId,variant,rate,fixed}=r
  check(same({...single('result'),evidencePath:'evidence.sqlite'},run) &&
    same(single('configuration'),{id,revision,campaignId,variant,rate,scope,fixed}),'sqlite_events')
  const {start}=single('offer')
  const count=db.prepare('SELECT (SELECT count(*) FROM journal) j,(SELECT count(*) FROM dispatch) d,'+
    '(SELECT count(*) FROM arrivals) a,(SELECT count(*) FROM samples) s').get()!
  check(count.j===n && count.d===n && count.a===n+1 && count.s===m.clockSamples &&
    count.s===2+2*r.offered+n+2*r.cuts+1+m.archiveReads,'offer_totals')
  const stamps=new Set(db.prepare('SELECT mono,utc FROM samples').all().map(v=>v.mono+'/'+v.utc))
  const events=db.prepare('SELECT a.*,d.at dispatch,j.owner,j.seq,j.digest,j.commitMs,j.raw,j.seen,j.seenUTC,j.queryMs,j.queryUTC '+
    'FROM arrivals a LEFT JOIN dispatch d USING(idx) LEFT JOIN journal j USING(idx) ORDER BY a.idx').all() as JournalOffer[]
  const attempts=verifyAbortOffers(events,stamps,n,start,r.offerMs,r.failures[0])
  const rows:Version[]=[]
  for(let i=0;i<n;i++)rows.push(version(i,events[i],rows.at(-1)))
  const phases=r.stalls.phases
  check(attempts+1===m.attempts && attempts-n===m.retries && m.attempts===r.http.mutations &&
    phases.sample.count===count.s && phases.attempt.count===m.attempts && phases.receipt.count===n &&
    phases.retry.count===m.retries && phases.arrival.count===n+1 && phases.send.count===n+1,'attempts')
  return {events,rows,attempts}
}

// Retain the final send in the schedule. A dispatch row is persisted alongside
// the first receipt, so its absence alone never proves the request didn't run.
export function verifyAbortOffers(rows:Record<string,unknown>[],stamps:Set<string>,n:number,start:number,offerMs:number,
  failure:Report['failures'][number]) {
  const events=rows as Offer[]
  check(nat(n) && n>0 && events.length===n+1 && failure.stage==='mutation','extra_offer')
  let attempts=0
  for(const [i,e] of events.entries()) {
    check(e.idx===i && e.due===start+1000*i && Number.isFinite(e.submitted) && Number.isFinite(e.sent) &&
      e.submitted>=e.due-2 && e.submitted<=e.sent &&
      (!i || events[i-1].received!<=e.submitted) && nat(e.sentUTC) && stamps.has(e.sent+'/'+e.sentUTC),'submit')
    if(i===n) {
      check(e.attempts===1 && e.dispatch===null && e.seq===null && e.received===null &&
        e.receivedUTC===null && e.receipt===null && e.error==='fetch failed' &&
        e.error===failure.message && e.sent<=failure.at && failure.at<=start+offerMs,'unexplained_offer')
      break
    }
    check(e.attempts===(i%10?1:2) && e.error===null && typeof e.receipt==='string' && e.seq===i+1 &&
      Number.isFinite(e.dispatch) && Number.isFinite(e.received) && nat(e.queryUTC) && nat(e.seenUTC) &&
      e.sent<=e.dispatch! && e.dispatch!<=e.received! && nat(e.receivedUTC) &&
      stamps.has(e.received+'/'+e.receivedUTC) && e.sent<=e.queryMs! && e.sent<=e.seen! &&
      stamps.has(e.queryMs+'/'+e.queryUTC) && stamps.has(e.seen+'/'+e.seenUTC),'ack')
    attempts+=e.attempts
  }
  return attempts
}

type Trace=ReturnType<typeof trace>
function proofs(db:DatabaseSync,r:Report,t:Trace) {
  const docs=new Map<string,Doc>(),edges=new Map<string,Edge>()
  const cuts=db.prepare("SELECT value FROM events WHERE kind='cut' ORDER BY rowid").all()
  check(cuts.length===r.cuts && cuts.length>0,'cut_count')
  let cursor=0,compactions=0,final:string[]=[]
  for(const [k,e] of cuts.entries()) {
    const c=JSON.parse(String(e.value)),end=c.audited
    check(nat(end) && end>=cursor && end<=t.rows.length && end-cursor===c.delta &&
      c.final===(k===cuts.length-1) && c.compact===(c.final || (k+1)%4===0) &&
      c.reverse===(c.compact || (k+1)%3!==0) && c.stats.length===6,'cut')
    if(c.compact) compactions++
    for(;cursor<end;cursor++) {
      const v=t.rows[cursor],s=t.events[cursor]
      check(s.queryMs===c.observed && s.queryUTC===c.observedUTC,'first_visible')
      const common={...head(v),type:v.type,id:v.id}
      docs.set(v.id,{...common,deleted:v.deleted,data:v.data,content:v.content,h:v.h})
      for(const edge of v.rels) edges.set(v.id+' '+edge.ref,{...common,...edge})
    }
    check(end>0 && same(c.target.heads,[head(t.rows[end-1])]) && same(c.target.scope,scope),'pin')
    const d=[...docs.values()],evidence=[...edges.values()]
    final=[d,evidence,evidence,evidence.filter(e=>!e.deleted && e.ref===hot),
      d.filter(v=>!v.deleted && JSON.parse(v.data).tier===1),
      d.filter(v=>!v.deleted && v.id==='post-000000')].map(fingerprint)
    check(same(c.proof,final),'query_results')
  }
  check(cursor===t.rows.length && compactions===r.meters.compactions,'cut_coverage')
  return final
}

function sink(db:DatabaseSync,dir:string,r:Report,t:Trace) {
  const folder=join(dir,'inbox')
  check(lstatSync(folder).isDirectory(),'inbox')
  const files=new Set(readdirSync(folder).map(n=>'inbox/'+n))
  const hashes:string[]=[],first=new Map<number,number>()
  let bytes=0,records=0
  const decoder=new TextDecoder('utf-8',{fatal:true})
  check(files.size>0 && files.size<=400,'roll_limit')
  for(const f of db.prepare('SELECT * FROM objects ORDER BY key').iterate()) {
    const key=String(f.key)
    check(/^inbox\/[a-z0-9-]+\.json\.gz$/i.test(key) && files.delete(key),'sink_object')
    const name=join(dir,key),stat=lstatSync(name)
    check(stat.isFile() && f.bytes===stat.size && stat.size>0 && stat.size<=(8<<20) &&
      bytes+stat.size<=(64<<20),'sink_length')
    const raw=readFileSync(name)
    check(raw.length===stat.size && sha(raw)===f.hash,'sink_digest')
    hashes.push(f.hash)
    bytes+=stat.size
    const before=records
    const text=decoder.decode(gunzipSync(raw,{maxOutputLength:16<<20}))
    for(const line of text.replace(/\n$/,'').split('\n')) {
      const item=JSON.parse(line)
      for(const o of Array.isArray(item)?item:[item]) {
        check(same(Object.keys(o),['payload']) && typeof o.payload==='string','envelope')
        const i=Number(JSON.parse(o.payload).seq)-1
        check(nat(i) && i<t.rows.length && o.payload===t.events[i].raw &&
          typeof f.seen==='number' && (f.seen!==t.events[i].seen || f.seenUTC===t.events[i].seenUTC),'extra_sink_row')
        first.set(i,Math.min(first.get(i)??Infinity,f.seen))
        records++
      }
    }
    check(records>before,'empty_roll')
  }
  const duplicates=records-t.rows.length
  check(!files.size && t.rows.every((_,i)=>first.get(i)===t.events[i].seen) &&
    duplicates===r.meters.duplicates && 2*hashes.length===r.meters.archiveReads &&
    2*bytes===r.meters.archiveBytes,'sink_coverage')
  return {objects:hashes.length,bytes,records,duplicates,hashesSha256:hash(hashes)}
}

// Fresh in-memory R2. MD5 reproduces the local single-part ETag encoded
// in manifests; independent SHA-256 comparisons authenticate all bytes.
function memory():Bucket {
  const files=new Map<string,{data:ArrayBuffer,etag:string}>()
  return {
    async get(key,options?:Parameters<Bucket['get']>[1]) {
      const f=files.get(key)
      if(!f)return null
      const {etag,data}=f,range=options?.range
      if(options)check('etagMatches' in options.onlyIf && options.onlyIf.etagMatches===etag,'etag')
      const bytes=range?data.slice(range.offset,range.offset+range.length):data
      return {etag,size:data.byteLength,range,arrayBuffer:async()=>bytes,text:async()=>new TextDecoder().decode(bytes)}
    },
    async put(key,value,{onlyIf,sha256}) {
      const previous=files.get(key)
      if('etagMatches' in onlyIf?previous?.etag!==onlyIf.etagMatches:!!previous)return null
      const data=typeof value==='string'?new TextEncoder().encode(value).buffer:value
      if(sha256)check(sha(new Uint8Array(data))===sha256,'replay_hash')
      const etag=createHash('md5').update(new Uint8Array(data)).digest('hex')
      files.set(key,{data,etag})
      return {etag,size:data.byteLength}
    }
  }
}

async function replay(rows:Version[],proof:string[],saved:Report['replay']) {
  const {Projection}=await import('../src/projection/index.ts')
  const writes={reads:0,bytes:0,putAttempts:0,putBytes:0}
  const p=new Projection(memory(),{onProjection:({coordinator})=>{
    for(const key of Object.keys(writes) as (keyof typeof writes)[])writes[key]+=coordinator[key]
  }})
  let pos=0,publications=0
  do {
    const batch=rows.slice(pos,pos+512)
    pos+=batch.length
    const last=batch.length<512
    publications++
    await p.publish(scope,[head(rows[pos-1])],batch,{compact:last || publications%4===0,reverse:last})
    if(last)break
  } while(pos<=rows.length)
  const pin=await p.pin(scope)
  check(same(saved.pin,pin) && same(saved.writes,writes) && saved.count===rows.length &&
    saved.publications===publications,'replay_commit')
  const queries:Query[]=[{kind:'where',where:{},includeDeleted:true},{kind:'outgoing',includeDeleted:true},
    {kind:'incoming',includeDeleted:true},{kind:'incoming',target:hot},
    {kind:'where',where:{tier:1}},{kind:'point',id:'post-000000'}]
  let bytes=0
  for(const [i,q] of queries.entries()) {
    const answer=await p.query([scope],q,{asOf:[pin.commit]})
    check(same(answer.pins,[pin]) && fingerprint(answer.rows)===proof[i],'replay_answers')
    bytes+=answer.stats.bytes
  }
  check(bytes===saved.bytes,'replay_reads')
  return {positions:pos,queries:queries.length,publications,matchingCommit:true,bytes,writes}
}

export async function auditAborted(dir:string,pilotPath:string) {
  const file=join(dir,'evidence.sqlite'),rp=join(dir,'result.json'),fp=join(dir,'frontiers.json')
  const pilot=json<EndurancePilot>(pilotPath),report=json<Report>(rp),frontiers=json<{samples:Sample[]}>(fp)
  const p=pilot.data,r=report.data,f=frontiers.data,m=r.meters,n=r.accepted
  const profile=admission(3600)
  check(p.scenario==='endurance-compact' && same(p.limits,profile.limits) &&
    same(p.meters,profile.meters) && p.estimatedUSD===profile.estimatedUSD &&
    r.id==='hosted-compact-3600-'+Date.parse(p.started) && r.campaignId===p.campaignId &&
    p.dotdo===r.revision.dotdo && p.primitives===r.revision.primitives &&
    same(p.events.map(e=>e.stage),['started','preview ready','transport observations',
      'bounded window','owner frontiers','verified teardown']) &&
    same((p.events[1].details as {revision:unknown}).revision,r.revision) &&
    (p.events[5].details as {passed:boolean}).passed===false,'pilot')
  const failures=r.failures.map(e=>({stage:e.stage,at:e.at,messageSHA256:sha(e.message)}))
  check(same(p.events[3].details,{...r,http:p.stats,failures}) &&
    same(r.http,windowHttp(p.stats,verifyHttp(f.samples,r.http,profile.limits.clientRequests))),'pilot_result')
  check(r.pass===false && r.scored===false && r.capacityFailure===false && r.exact===true &&
    r.seconds===3600 && r.rate===1 && r.planned===3600 && r.variant==='compact' &&
    r.fixed.slots===4 && r.fixed.retryEvery===10 && hash(r.fixed)===r.workloadHash &&
    r.clockUncertain===false && r.interrupted===null && r.recovered===null && r.recoveredUnderLoad===false &&
    same(failures.map(e=>e.stage),['mutation','interruption','backlog']) &&
    hex.test(r.revision.stallWitness) && r.stalls.schema===1 && r.stalls.unfinished===0 &&
    nat(n) && n>0 && n+1===r.offered && r.offered<1800 && m.maxInFlight===1 &&
    [r.committed,r.audited,r.sinkVerified,r.verified,r.queryable,r.sql.receipts].every(v=>v===n) &&
    r.finalPending===0 && r.sql.pendingBefore===0 && r.sql.pendingAfter===0,'aborted_profile')
  const transport=p.events[2].details as Transport
  const expected={'telemetry-200':2,'status-200':2+f.samples.length,'query-403':2,'sync-200':2,
    'query-200':1,'mutate-200':m.attempts-1,'advance-200':r.cuts-1,'query-session-200':r.cuts,
    'history-200':m.historyPages,...(m.waits>0 && {'sync-503':m.waits})}
  check(same(transport.statuses,expected) && same(transport.timeouts,{}) &&
    Object.values(expected).reduce((a,b)=>a+Number(b),0)+1===p.stats.requests &&
    p.stats.retries===0 && p.stats.mutationRetries===0 && p.stats.denials===2 &&
    p.stats.applicationErrors===m.waits && p.stats.transportErrors===0,'transport')
  await sealed(file,r)
  const owner=await auditFrontiers(dir),status=f.samples.at(-1)!
  check(same(p.events[4].details,owner) && owner.reason==='pending_growth' &&
    owner.pass===false && owner.benchmarkPass===false && owner.resultSha256===report.sha &&
    owner.frontiersSha256===frontiers.sha && owner.evidenceSha256===r.sha256 &&
    status.sent>=r.failures[0].at && status.kind==='sync' && status.status!.pending===0 &&
    status.status!.receipts===n && (['committed','audited','delivered','published'] as const).every(k=>
      same(status.status![k],r.replay.pin.heads[0])),'owner_frontiers')
  const db=new DatabaseSync(pathToFileURL(file).href+'?immutable=1&mode=ro',{readOnly:true})
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY')
    check(db.prepare('PRAGMA quick_check').get()?.quick_check==='ok','sqlite_integrity')
    const t=trace(db,r)
    const archive=sink(db,dir,r,t)
    const answers=proofs(db,r,t)
    const rebuilt=await replay(t.rows,answers,r.replay)
    check(same(sink(db,dir,r,t),archive) && transport.initialGets===archive.objects &&
      transport.terminalGets===archive.objects,'archive_reads')
    await sealed(file,r)
    check(json(rp).sha===report.sha && json(fp).sha===frontiers.sha &&
      json(pilotPath).sha===pilot.sha,'changed_evidence')
    return {schema:1,status:'aborted',pass:false,scored:false,admitted:0,prefixVerified:n,
      failedIndex:n,planned:r.planned,offered:r.offered,accepted:n,attempts:m.attempts,
      mutationResponses:t.attempts,unanswered:1,intentionalRetries:m.retries,httpAttempts:p.stats.requests,
      cuts:r.cuts,proofs:6*r.cuts,compactions:m.compactions,ownerSamples:f.samples.length,
      terminalPending:0,sink:archive,replay:rebuilt,pilotSHA256:pilot.sha,resultSha256:report.sha,
      evidenceSha256:r.sha256,frontiersSha256:frontiers.sha,workloadHash:r.workloadHash}
  } finally { db.close() }
}

if(import.meta.main) {
  try {
    check(process.argv.length===4,'expected_closed_directory_and_private_pilot')
    console.log(JSON.stringify(await auditAborted(process.argv[2],process.argv[3]),null,2))
  } catch(e) {
    console.error(JSON.stringify({admitted:0,valid:false,reason:e instanceof Rejected?e.message:'unreadable_or_invalid'}))
    process.exitCode=1
  }
}
