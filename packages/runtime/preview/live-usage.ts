// One pre-teardown diagnostic. This module is separate from the controller,
// the measured window and the retrospective price and settlement paths.
import {createHash} from 'node:crypto'
import {closeSync,constants,fstatSync,mkdirSync,openSync,readSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {isDeepStrictEqual as same} from 'node:util'
import {session} from './access.ts'
import {admission,validHourlyCalls} from './limits.ts'
import {cadenceBinding} from './wire.ts'

const iso=(t:number)=>new Date(t).toISOString()
const hash=(b:string|Buffer)=>createHash('sha256').update(b).digest('hex')
const minute=60000,timeout=15000,maxBody=64*1024
const {limits,meters,estimatedUSD}=admission(3600)
const id=(v:unknown)=>typeof v==='string' && /^[a-f0-9]{32}$/.test(v)
const sha=(v:unknown)=>typeof v==='string' && /^[a-f0-9]{64}$/.test(v)
function check(ok:unknown):asserts ok { if(!ok) throw Error('live_usage_validation') }

// Both inputs are private files issued by preview/window.ts and preview/cloud.ts.
// Read through one descriptor even if the controller atomically replaces its file.
function snapshot(path:string) {
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try {
    const stat=fstatSync(fd)
    check(stat.isFile() && stat.uid===process.getuid?.() && !(stat.mode&0o077) &&
      stat.nlink===1 && stat.size>0 && stat.size<=1<<20)
    const bytes=Buffer.alloc(stat.size)
    check(readSync(fd,bytes,0,bytes.length,0)===stat.size && fstatSync(fd).size===stat.size)
    return {data:JSON.parse(bytes.toString('utf8')),digest:hash(bytes)}
  } finally { closeSync(fd) }
}

type IO={root:string,now:()=>number,session:typeof session,send:typeof fetch}
function active(io:IO,seed:string,time:string) {
  const inventory=snapshot(join(io.root,'dotdo-preview-'+seed+'.json'))
  const pilot=snapshot(join(io.root,'dotdo-pilot-'+time+'.json'))
  const inv=inventory.data,p=pilot.data,script='dotdo-trial-'+seed
  const now=io.now(),began=Number(time),start=Date.parse(inv.started)
  check(p.started===iso(began) && ['endurance-compact','endurance-control'].includes(p.scenario) &&
    typeof p.campaignId==='string' && /^[a-z0-9-]{1,40}$/.test(p.campaignId) &&
    same(p.limits,limits) && same(p.meters,meters) && p.estimatedUSD===estimatedUSD)
  check(inv.account==='Semantics.dev' && inv.seed===seed && inv.profile==='endurance' &&
    start>=began && start-began<90000 && inv.expires===began+limits.seconds*1000 &&
    now+timeout<inv.expires && same(inv.cleanup,{}) && same(inv.failures,[]) &&
    !('verified' in inv || 'purge' in inv || 'blockedUntil' in inv || 'beforeCleanup' in inv.counts))
  check(Array.isArray(p.events) && p.events.length===2 && p.events[0].stage==='started' &&
    same(p.events[0].details.limits,limits) && Date.parse(p.events[0].time)>=began &&
    Date.parse(p.events[0].time)<=start && p.events[1].stage==='preview ready')
  const {time:when,details:{name,revision:r}}=p.events[1]
  const ready=Date.parse(when)
  check(name===script && ready>=start && now+timeout<ready+3600_000 &&
    r.dotdo===p.dotdo && r.primitives===p.primitives &&
    [r.dotdo,r.primitives].every(v=>typeof v==='string' && /^[a-f0-9]{40}$/.test(v)) &&
    [r.driver,r.sustained,r.bundle,r.runner,r.frontiers,r.wire,r.checker].every(sha) &&
    r.cadence==='every-eligible-v1' && r.cadenceSha256===cadenceBinding(r))
  check(inv.created.worker.name===script && inv.created.bucket.name===script &&
    Number.isFinite(Date.parse(inv.created.bucket.created)) &&
    Array.isArray(inv.namespaces) && inv.namespaces.length===3 &&
    inv.namespaces.every(id) && new Set(inv.namespaces).size===3)
  for(const kind of ['queue','dlq','streams','sinks','pipelines']) {
    const expected=kind==='queue'||kind==='dlq'?script+'-'+kind:'dd_'+seed+'_'+kind
    check(inv.created[kind].name===expected && id(inv.created[kind].id))
  }
  check(Object.keys(inv.created).length===7 && Array.isArray(inv.events) &&
    inv.events.some((v:string)=>v.endsWith(' authenticated preview reachable, anonymous 403, bundle '+r.bundle)) &&
    !inv.events.some((v:string)=>/controller HTTP|cleanup|stopped consumer/i.test(v)))
  const auth=inv.events.filter((v:string)=>v.includes('control plane HTTP') || v.includes('control plane session'))
  check(auth.length===0 || auth.length===2 && auth[0].endsWith(' control plane HTTP 401') &&
    / control plane session refreshed in \d+ ms$/.test(auth[1]))
  // An expiring grant alone doesn't prove the runner is still operating.
  const last=inv.events.at(-1)
  check(typeof last==='string' && /^\S+ inventory page 1 count [1-9]\d* inbox$/.test(last))
  const seen=Date.parse(last.split(' ')[0])
  check(seen>=ready && seen<=now && now-seen<=90000 &&
    Number.isSafeInteger(inv.counts.peakRolls) && inv.counts.peakRolls>0 && inv.counts.peakRolls<=limits.maxRolls! &&
    Number.isSafeInteger(inv.bytesRead) && inv.bytesRead>0 && inv.bytesRead<=limits.controllerBytes &&
    validHourlyCalls(inv.hourlyCalls,inv.requests,start,now) && inv.requests>0 &&
    inv.requests<limits.controllerRequests && inv.hourlyCalls.at(-1)>=ready)
  const since=iso(Math.ceil(ready/minute)*minute),until=iso(Math.floor((now-1000)/minute)*minute)
  check(since<until)
  return {script,now,since,until,inventorySHA256:inventory.digest,pilotSHA256:pilot.digest,
    resourcesSHA256:hash(JSON.stringify([inv.started,inv.created,inv.namespaces]))}
}

type Sums={requests:number,errors:number,cpuTimeUs:number}
type Status='observed'|'no-data'|'refused'|'invalid-response'|'request-failed'|'unavailable'
async function body(response:Response) {
  const reader=response.body?.getReader()
  check(reader)
  const parts:Buffer[]=[]
  let n=0
  try {
    for(;;) {
      const {done,value}=await reader.read()
      if(done) break
      n+=value.byteLength
      check(n<=maxBody)
      parts.push(Buffer.from(value))
    }
    return Buffer.concat(parts,n)
  } finally { await reader.cancel().catch(()=>{}) }
}

function parse(raw:Buffer,script:string):Sums|null {
  const value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw))
  check(value.errors==null || same(value.errors,[]))
  const accounts=value.data?.viewer?.accounts
  check(Array.isArray(accounts) && accounts.length===1)
  const rows=accounts[0]?.r
  check(Array.isArray(rows) && rows.length<=1)
  if(!rows.length) return null
  check(rows[0]?.dimensions?.scriptName===script)
  const {requests,errors,cpuTimeUs}=rows[0].sum
  check([requests,errors,cpuTimeUs].every(n=>Number.isFinite(n) && n>=0 && n<=Number.MAX_SAFE_INTEGER) &&
    errors<=requests && requests>0)
  return {requests,errors,cpuTimeUs}
}

// No ambient request function in the library. Only the explicit CLI connects
// the account-verified access helper and the real transport.
export async function liveUsage(args:string[],io:IO) {
  const [flag,seed,time]=args
  check(args.length===3 && flag==='--semantics' && /^[a-f0-9]{24}$/.test(seed) && /^\d{13}$/.test(time))
  const a=active(io,seed,time)
  const scriptSHA256=hash(a.script)
  const dir=join(io.root,'dotdo-live-usage-'+scriptSHA256)
  const save=(file:string,data:unknown)=>writeFileSync(join(dir,file),JSON.stringify(data)+'\n',
    {flag:'wx',mode:0o600,flush:true})
  // mkdir is the exclusive, per-script claim. Never reclaim it after failure,
  // interruption, expiry, refusal, or a changed pilot timestamp.
  mkdirSync(dir,{mode:0o700})
  const claim={schema:1,scriptSHA256,started:iso(Number(time)),claimedAt:iso(a.now),
    pilotSHA256:a.pilotSHA256,inventorySHA256:a.inventorySHA256,resourcesSHA256:a.resourcesSHA256}
  save('claim.json',claim)
  const query='query($a:String!,$s:Time!,$u:Time!){viewer{accounts(filter:{accountTag:$a}){r:'+
    'workersInvocationsAdaptive(limit:2,filter:{datetime_geq:$s,datetime_lt:$u,scriptName:"'+a.script+
    '"}){dimensions{scriptName} sum{requests errors cpuTimeUs}}}}}'
  const result={...claim,partial:true,scoreEligible:false,requests:0,querySHA256:hash(query),
    since:a.since,until:a.until,dispatchInventorySHA256:null as string|null,sent:null as string|null,
    httpStatus:null as number|null,responseSHA256:null as string|null,sums:null as Sums|null,
    status:'unavailable' as Status}
  try {
    const auth=await io.session()
    const live=active(io,seed,time)
    check(live.pilotSHA256===a.pilotSHA256 && live.resourcesSHA256===a.resourcesSHA256 &&
      live.now>=a.now && live.now-a.now<=60000)
    result.dispatchInventorySHA256=live.inventorySHA256
    result.sent=iso(live.now)
    result.requests=1
    result.status='request-failed'
    const response=await io.send('https://api.cloudflare.com/client/v4/graphql',{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(timeout),
      headers:{authorization:'Bearer '+auth.token,'content-type':'application/json'},
      body:JSON.stringify({query,variables:{a:auth.account,s:a.since,u:a.until}})})
    result.httpStatus=response.status
    const refused=[401,403,429].includes(response.status)
    result.status=refused?'refused':'invalid-response'
    const bytes=await body(response)
    result.responseSHA256=hash(bytes)
    if(response.status===200) {
      result.sums=parse(bytes,a.script)
      result.status=result.sums?'observed':'no-data'
    }
  } catch { /* Preserve only the last completed stage. Never retry. */ }
  const report={...result,readAt:iso(io.now())}
  save('result.json',report)
  return report
}

if(import.meta.main) {
  try {
    const result=await liveUsage(process.argv.slice(2),{root:tmpdir(),now:Date.now,session,send:fetch})
    console.log(JSON.stringify(result))
    if(result.status!=='observed') process.exitCode=1
  } catch {
    console.error('Live probe unavailable. Require --semantics <seed> <pilot timestamp> and a fresh, unclaimed active hour.')
    process.exitCode=1
  }
}
