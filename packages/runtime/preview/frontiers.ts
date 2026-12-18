// Offline supplement for the single-owner hosted v3 admission. The frozen
// window checker remains responsible for replay, authorization and query truth.
import {createHash} from 'node:crypto'
import {createReadStream,existsSync,lstatSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {pathToFileURL} from 'node:url'
import {isDeepStrictEqual as equal} from 'node:util'
import {auditCadence,type WireCall} from './cadence.ts'
import type {Head} from 'digital-objects/durable-contract'
import type {OwnerStatus} from '../src/client.ts'
import type {Pin} from '../src/projection/model.ts'
import type {summarizeTrial} from '../src/telemetry-model.ts'
import type {Result} from '../bench/sustained.ts'

export const environment='Semantics.dev disposable managed stream. Local independent replay. Owner frontiers SHA-256 '
export type ProbeHttp={requests:number,retries:number,bytes:number,transportErrors:number,applicationErrors:number,denials:number}
export interface Sample {
  kind:'advance'|'sync'
  pin:Pin
  sent:number
  sentUTC:number
  received:number
  receivedUTC:number
  http:ProbeHttp
  status:OwnerStatus|null
}
export const emptyHttp=():ProbeHttp=>({requests:0,retries:0,bytes:0,transportErrors:0,applicationErrors:0,denials:0})
const names=Object.keys(emptyHttp()) as (keyof ProbeHttp)[]
const prefix=(name:string,key:string)=>name+key[0].toUpperCase()+key.slice(1)
export function windowHttp(total:Record<string,number>,probe:ProbeHttp) {
  // Keep the original request identities for bench/audit-window.ts. Expose
  // the additive counters and all attempts explicitly. The pilot uses total.
  const base={...total}
  for(const k of names) {
    base[k]-=probe[k]
    base[prefix('frontier',k)]=probe[k]
    base[prefix('total',k)]=total[k]
  }
  return base
}
const natural=(n:number)=>Number.isSafeInteger(n)&&n>=0
const sha=(data:string|Uint8Array)=>createHash('sha256').update(data).digest('hex')
const hex=/^[0-9a-f]{64}$/
class Invalid extends Error {}
function check(ok:unknown,code:string):asserts ok { if(!ok) throw new Invalid(code) }
const scope={tenant:'synthetic',env:'preview',ns:'window.bench.example',branch:'main',variant:'control'}
const requestBytes=Buffer.byteLength(JSON.stringify({scope,owner:'writer-0'}))
function head({tenant,env,ns,branch,variant,owner,obj,gen,epoch,seq,digest}:Head):Head {
  return {tenant,env,ns,branch,variant,owner,obj,gen,epoch,seq,digest}
}

type Position={head:Head,ts:number,queryMs:number,sentUTC:number,receivedUTC:number}
type Cut={at:number,began:number,final:boolean,target:Pin,observed:number,observedUTC:number}
type Trial={seconds:number,offer:number,history:Position[],cuts:Cut[],projections:number[],start:number}

// Include rows committed between samples. A row exits pending only upon
// positive confirmation, even if its first observed pending count was zero.
export function verifySamples(samples:Sample[],trial:Trial) {
  const {history,cuts,projections,start,offer}=trial
  check(history.length && samples.length===cuts.length+1 && samples.length===projections.length,'sample_count')
  const first=history[0].head
  const empty={...first,seq:'0',digest:'0'.repeat(64)}
  const keys=['committed','delivered','audited','published'] as const
  const prior={committed:0,delivered:0,audited:0,published:0}
  let covered=0,acked=0,last=start,lastUTC=start,maxPending=0,maxAuditAgeMs=0,maxPendingAgeMs=0,probeMs=0
  const quarters=[{sum:0,n:0},{sum:0,n:0}]
  const replies=history.map((p,i)=>({at:p.receivedUTC,seq:i+1})).sort((a,b)=>a.at-b.at)
  for(const [i,s] of samples.entries()) {
    const c=cuts[i-1],status=s.status
    check(status,'status_failed')
    const began=i?c.began:start
    check(Number.isFinite(s.sent) && Number.isFinite(s.received) && s.kind===(i && !c.final?'advance':'sync') && s.sent>=last-3 && s.sent>=began-3 &&
      s.received>=s.sent && s.received<=projections[i]+3 && projections[i]-s.received<=250 &&
      projections[i]<=(i?c.observed:offer) && s.sentUTC>=lastUTC &&
      natural(s.sentUTC) && natural(s.receivedUTC) && s.receivedUTC>=s.sentUTC &&
      Math.abs(s.receivedUTC-s.received-(i?c.observedUTC-c.observed:0))<=10 &&
      Math.abs((s.received-s.sent)-(s.receivedUTC-s.sentUTC))<=10,'sample_clock')
    last=s.received
    lastUTC=s.receivedUTC
    probeMs+=s.received-s.sent
    const target=i?c.target:{scope,heads:[empty],commit:s.pin.commit}
    check(equal(s.pin,target) && equal(s.pin.scope,scope) && hex.test(s.pin.commit) &&
      s.pin.heads.length===1 && equal(s.pin.heads[0],status.published),'pin')
    const now={...prior}
    for(const key of keys) {
      const h=status[key],n=Number(h.seq)
      check(natural(n) && n>=prior[key] && n<=history.length &&
        equal(h,n?history[n-1].head:empty),'head')
      now[key]=n
    }
    const {committed,delivered,audited,published}=now
    const released=Math.min(audited,published)
    if(!i) check(committed===0,'warmup')
    while(acked<replies.length && replies[acked].at<s.sentUTC-2) {
      check(replies[acked++].seq<=committed,'acknowledged_position')
    }
    check(delivered<=committed && audited<=delivered && published<=committed &&
      status.receipts===committed && status.pending===committed-released,'pending')
    for(let j=prior.committed;j<committed;j++) check(history[j].sentUTC<=s.receivedUTC,'future_commit')
    for(let j=prior.published;j<published;j++) check(i && history[j].queryMs===c.observed,'query_cut')
    for(let j=prior.audited;j<audited;j++) {
      const age=s.receivedUTC-history[j].ts
      check(age>=0,'audit_clock')
      maxAuditAgeMs=Math.max(maxAuditAgeMs,age)
    }
    for(;covered<released;covered++) maxPendingAgeMs=Math.max(maxPendingAgeMs,s.receivedUTC-history[covered].ts)
    maxPending=Math.max(maxPending,status.pending)
    const progress=(s.received-offer)/(1000*trial.seconds)
    const q=progress>=.1 && progress<.35 ? quarters[0] : progress>=.65 && progress<.90 ? quarters[1] : null
    if(i && !c.final && q) { q.sum+=status.pending; q.n++ }
    Object.assign(prior,now)
  }
  check(cuts.at(-1)?.final && covered===history.length && keys.every(k=>prior[k]===covered),'incomplete')
  const [earlyPending,latePending]=quarters.map(q=>q.n?q.sum/q.n:null)
  return {covered,probeMs,maxPending,maxAuditAgeMs,maxPendingAgeMs,earlyPending,latePending}
}

export function stablePending(seconds:number,early:number|null,late:number|null) {
  return seconds<3600 || (early!==null && late!==null && late<=early+15)
}

// The independently retained object bytes are a lower bound on what was
// visible before the call. Files may arrive during it. Only credit a prefix.
export function matchPolls(samples:Sample[],calls:WireCall[],seen:number[]) {
  const ok=calls.filter(c=>c.kind==='ok')
  check(samples.length===ok.length,'poll_count')
  let prefix=0
  for(const [i,s] of samples.entries()) {
    const call=ok[i]
    check(call.op===s.kind && call.received<=s.sent && call.receivedUTC<=s.sentUTC &&
      call.pinSha256===sha(JSON.stringify(s.pin)),'poll_sample')
    while(prefix<seen.length && seen[prefix]<call.sent-3) prefix++
    check(s.status && Number(s.status.audited.seq)>=prefix,'stale_audit')
  }
}

export type HostedReport=Omit<Result,'revision'|'interrupted'|'recovered'> & {
  revision:Record<string,string>
  interrupted:number|null
  recovered:number|null
  environment:string
  sha256:string
  http:Record<string,number>
  sql:ReturnType<typeof summarizeTrial>
}
type Sidecar={schema:number,evidenceSha256:string,samples:Sample[],calls:WireCall[]}

function retained(db:DatabaseSync,report:HostedReport) {
  function one(kind:string) {
    const rows=db.prepare('SELECT value FROM events WHERE kind=?').all(kind)
    check(rows.length===1,'event_count')
    return JSON.parse(String(rows[0].value))
  }
  const {environment:env,evidenceBytes,sha256,http,sql,...run}=report
  check(equal({...one('result'),evidencePath:'evidence.sqlite'},run),'result')
  const f=run.fixed
  check(f.format==='pipeline' && f.version===3 && f.clock==='utc-endpoints-v1' &&
    f.owners===1 && f.pendingBudgetMs===90000 && f.intervalMs===15000 &&
    f.maxCalls===(run.seconds===120?600:8000) && (run.seconds===120 || run.seconds===3600) && run.scored===false,'profile')
  check(run.exact && run.verified===run.accepted && run.verified>0,'incomplete_window')
  const history:Position[]=[]
  const query='SELECT j.*,a.sentUTC,a.receivedUTC,a.receipt FROM journal j JOIN arrivals a USING(idx) ORDER BY j.seq'
  for(const row of db.prepare(query).iterate()) {
    const version=JSON.parse(String(row.raw))
    const {digest,...payload}=version
    const h=head(version)
    check(digest===row.digest && digest===sha(JSON.stringify(payload)) && row.commitMs===version.ts &&
      natural(version.ts) && natural(Number(row.sentUTC)) && natural(Number(row.receivedUTC)) &&
      row.sentUTC!==null && row.receivedUTC!==null && hex.test(h.obj) && h.obj===(history[0]?.head.obj??h.obj) &&
      version.prev===(history.at(-1)?.head.digest??'0'.repeat(64)) && row.seq===history.length+1 &&
      equal(h,{...scope,owner:'writer-0',obj:h.obj,gen:1,epoch:1,digest,seq:String(row.seq)}) &&
      equal(h,head(JSON.parse(String(row.receipt)))),'journal')
    history.push({head:h,ts:version.ts,queryMs:Number(row.queryMs),
      sentUTC:Number(row.sentUTC),receivedUTC:Number(row.receivedUTC)})
  }
  const projections=db.prepare("SELECT at FROM events WHERE kind='projection' ORDER BY rowid").all().map(e=>Number(e.at))
  const cuts=db.prepare("SELECT at,value FROM events WHERE kind='cut' ORDER BY rowid").all().map(e=>{
    const {target,observed,observedUTC,began,final}=JSON.parse(String(e.value))
    return {target,observed,observedUTC,began,final,at:Number(e.at)}
  })
  check(history.length===run.verified && cuts.length===run.cuts,'coverage')
  return {history,cuts,projections,seconds:Number(run.seconds),start:Date.parse(run.startedAt),offer:Number(one('offer').start)}
}

export function verifyHttp(samples:Sample[],http:Record<string,number>,limit:number) {
  const totals=emptyHttp()
  for(const s of samples) {
    for(const k of names) {
      check(natural(s.http[k]),'sample_http')
      totals[k]+=s.http[k]
    }
    check(s.http.bytes===requestBytes*s.http.requests,'status_bytes')
    if(s.status) check(s.http.requests===1+s.http.retries && s.http.retries<=2 &&
      s.http.transportErrors===s.http.retries && !s.http.applicationErrors &&
      !s.http.denials && s.http.bytes>0,'status_http')
  }
  for(const k of names) check(natural(http[k]) && totals[k]===http[prefix('frontier',k)] &&
    totals[k]+http[k]===http[prefix('total',k)],'total_http')
  check(http.totalRequests<=limit && http.totalBytes<=(limit===600?4:24)*2**20,'budget')
  return totals
}

async function checkDatabase(file:string,expected:string,bytes:number) {
  const stat=lstatSync(file)
  check(stat.isFile() && stat.size===bytes && bytes<=512<<20,'database_size')
  const h=createHash('sha256')
  for await(const data of createReadStream(file)) h.update(data)
  check(h.digest('hex')===expected && !['-wal','-shm','-journal'].some(k=>existsSync(file+k)),'database_hash')
}

function read<T=unknown>(file:string) {
  const stat=lstatSync(file)
  check(stat.isFile() && stat.size<=4<<20,'file_size')
  const body=readFileSync(file)
  return {hash:sha(body),data:JSON.parse(body.toString()) as T}
}

// The exposed summary contains no identities, responses, exception text or paths.
export async function auditFrontiers(dir:string) {
  const summary={schema:1,scored:false,benchmarkPass:false,resultSha256:'',evidenceSha256:'',frontiersSha256:'',
    requests:0,frontierRequests:0,frontierRetries:0,bytes:0,frontierBytes:0,samples:0,failedSamples:0}
  try {
    const result=read<HostedReport>(join(dir,'result.json')),sidecar=read<Sidecar>(join(dir,'frontiers.json'))
    const r=result.data,h=r.http,samples:Sample[]=sidecar.data.samples
    const current=r.revision?.cadence!==undefined
    if(current) {
      const {cadence,cadenceSha256,runner,frontiers,bundle,wire,checker}=r.revision
      check(cadence==='every-eligible-v1' && [runner,frontiers,bundle,wire,checker].every(x=>hex.test(x)) &&
        cadenceSha256===sha(JSON.stringify([cadence,runner,frontiers,bundle,wire,checker])),'protocol')
    }
    check(r.environment===environment+sidecar.hash && sidecar.data.schema===(current?2:1) &&
      sidecar.data.evidenceSha256===r.sha256 && hex.test(r.sha256) && Array.isArray(samples) &&
      typeof r.pass==='boolean' && r.evidencePath==='evidence.sqlite','binding')
    check([h.totalRequests,h.totalBytes,h.frontierRequests,h.frontierRetries,h.frontierBytes].every(natural),'counters')
    Object.assign(summary,{benchmarkPass:r.pass,resultSha256:result.hash,evidenceSha256:r.sha256,
      frontiersSha256:sidecar.hash,requests:h.totalRequests,frontierRequests:h.frontierRequests,
      frontierRetries:h.frontierRetries,bytes:h.totalBytes,frontierBytes:h.frontierBytes,samples:samples.length,
      failedSamples:samples.filter(s=>!s.status).length})
    verifyHttp(samples,h,r.fixed.maxCalls)
    if(samples.every(s=>Number.isFinite(s.sent) && Number.isFinite(s.received) && s.received>=s.sent))
      Object.assign(summary,{probeMs:samples.reduce((n,s)=>n+s.received-s.sent,0)})
    const file=join(dir,'evidence.sqlite')
    await checkDatabase(file,r.sha256,r.evidenceBytes)
    const db=new DatabaseSync(pathToFileURL(file).href+'?immutable=1&mode=ro',{readOnly:true})
    let metrics
    try {
      db.exec('PRAGMA trusted_schema=OFF;PRAGMA query_only=ON;PRAGMA temp_store=MEMORY')
      check(!summary.failedSamples,'status_failed')
      metrics=verifySamples(samples,retained(db,r))
      if (current) {
        let polls
        try { polls=auditCadence(db,r,sidecar.data.calls) }
        catch { throw new Invalid('poll_cadence') }
        const seen=db.prepare('SELECT seen FROM journal ORDER BY seq').all().map(e=>e.seen)
        check(seen.every(n=>typeof n==='number' && Number.isFinite(n)),'observation')
        matchPolls(samples,sidecar.data.calls,seen as number[])
        Object.assign(summary,{cadenceSha256:r.revision.cadenceSha256,polls})
      }
    } finally { db.close() }
    await checkDatabase(file,r.sha256,r.evidenceBytes)
    check(read(join(dir,'result.json')).hash===result.hash && read(join(dir,'frontiers.json')).hash===sidecar.hash,'changed')
    const {earlyPending,latePending}=metrics
    const stable=stablePending(r.seconds,earlyPending,latePending)
    const age=Math.max(metrics.maxAuditAgeMs,metrics.maxPendingAgeMs)
    const reason=r.clockUncertain!==false?'clock':age>r.fixed.pendingBudgetMs?'audit_age':stable?null:'pending_growth'
    return {...summary,...metrics,stable,pass:!reason,reason}
  } catch(error) {
    return {...summary,pass:false,reason:error instanceof Invalid?error.message:'unreadable_evidence'}
  }
}

if(import.meta.main) {
  if(process.argv.length!==3) {
    console.error('Usage: node preview/frontiers.ts <closed-directory>')
    process.exitCode=2
  } else {
    const proof=await auditFrontiers(process.argv[2])
    console.log(JSON.stringify(proof,null,2))
    if(!proof.pass || !proof.benchmarkPass) process.exitCode=1
  }
}
