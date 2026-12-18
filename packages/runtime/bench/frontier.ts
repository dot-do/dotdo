// Read only the checked-in, sanitized summaries. No trial execution or account access.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'

function load(name:string) {
  const base=name.startsWith('coalescing-')?'':'../../../poc/mutation-parquet/handoff/evidence'
  return JSON.parse(readFileSync(join(import.meta.dirname,base,name+'.json'),'utf8'))
}

// Minimize the widths of clocks, numeric fields and revision to bound
// the required bytes from below. Permuting keys preserves size.
// Four IDs pass through each phase. The LF is mandatory for local NDJSON.
function coldScan() {
  const digest='0'.repeat(64)
  const link=(ref:string)=>({verb:'about',ref,deleted:0})
  const a=link('https://schema.org.ai/Dataset'),b=link('https://github.com/vercel/next.js')
  const phaseBytes=[[a,b],[],[a],[a],[b,a]].map((rels,i)=>Buffer.byteLength(JSON.stringify({
    tenant:'synthetic',env:'local',ns:'bench.example/test',branch:'main',variant:'control',
    owner:'writer-0',gen:1,epoch:1,obj:digest,seq:'1',ts:1,prev:digest,schema:1,source:'digital-objects',
    session:'window',actor:'writer',act:'bench-000000',step:0,event:['create','update','update','update','delete'][i],
    type:'Post',id:'post-000000',deleted:i===4?1:0,data:i===4?'':'{"tier":1,"revision":0}',
    content:i===4?'':digest.repeat(6),rels,h:'0',digest}))+1)
  const block=phaseBytes.reduce((n,b)=>n+4*b,0)
  const maxPositions=20*(1+Math.floor((16<<20)/block))-1
  assert(900*block>16<<20)
  return {phaseBytes,block,fivePerSecondHourBytes:900*block,maxPositions,
    offeredRateUpperBound:maxPositions/3600,verifiedRateUpperBound:maxPositions/3900}
}

type Run={pass:boolean,recovered:boolean,verified:number,elapsedMs:number,httpAttempts:number,
  ownerWrites:number,registryWrites:number,queryReads:number,publication:{reads:number,putAttempts:number},
  p99Ms:number,compactions:number,candidate?:boolean,rate?:number,coalesceMs?:number,workload:string}

function screen(runs:Run[]) {
  assert(runs.length && runs.every(r=>r.pass && r.recovered && r.workload===runs[0].workload))
  const sum=(f:(r:Run)=>number)=>runs.reduce((n,r)=>n+f(r),0)
  const verified=sum(r=>r.verified),http=sum(r=>r.httpAttempts),writes=sum(r=>r.ownerWrites+r.registryWrites)
  const reads=sum(r=>r.queryReads+r.publication.reads),puts=sum(r=>r.publication.putAttempts)
  const p99=runs.map(r=>r.p99Ms).sort((a,b)=>a-b)
  return {verified,http,writes,reads,puts,compactions:sum(r=>r.compactions),medianP99:p99[Math.floor(p99.length/2)],
    observedPerSecond:1000*verified/sum(r=>r.elapsedMs),
    // A sensitivity only. Attempts may collide and incomplete polls lack meters.
    weightedPerMillion:(writes+.3*http+.36*reads+4.5*puts)/verified}
}

function hosted(id:string) {
  const pilot=load('pilot-'+id.split('-')[0])
  const {usage,priceEstimate}=load('usage-'+id)
  const {result:r,sql}=pilot.events.find((e:{stage:string})=>e.stage==='bounded screen').details
  assert(r.exact && r.verified===20 && r.scored===false && !priceEstimate.scoreEligible &&
    priceEstimate.allInUSD===null && ['r2A','r2B','jsonSinkGB'].every(k=>Number.isFinite(usage[k])))
  return {arm:pilot.scenario,workload:r.workloadHash,pass:r.pass,observedPerSecond:20000/r.elapsedMs,
    p99:r.p99Ms,drain:r.drainMs,compactionMs:r.meters.compactionWallMs,
    freeCompactionRatio:r.elapsedMs/(r.elapsedMs-r.meters.compactionWallMs),
    cursorWritesPerChange:sql.complete?(sql.ownerSql.rowsWritten+sql.registrySql.rowsWritten)/20:null,
    commonScopedPerMillion:(4.5*usage.r2A+.36*usage.r2B+30000*usage.jsonSinkGB)/20}
}

const hours=[1,2,3].map(n=>{
  const {independent:i,reported:r}=load('window-w'+n)
  assert(i.exact && i.verified===7200 && !i.pass && !i.scored && i.owners===1 && i.projectors===1)
  return {n,p99:i.p99Ms,oldest:i.oldestPendingMs,cuts:i.cuts,compactions:i.maintenance,
    files:i.sink.objects,archiveBytes:i.sink.bytes,reads:r.meters.queryReads,requests:r.client.requests,
    writes:r.sql.owner.rowsWritten+r.sql.registry.rowsWritten,missed:r.meters.missedTicks,
    observerCpuSeconds:(r.observerCpuMicros.user+r.observerCpuMicros.system)/1e6}
})
const receipts:Run[]=load('receipt-1797526791156').runs
const coalesced:Run[]=load('coalescing-1797527764059').runs
assert(receipts.length===6 && coalesced.length===8)
for(const runs of [receipts,coalesced]) assert(new Set(runs.map(r=>r.workload)).size===1)
const s=['1797526950976-1797528643759','1797527089096-1797528670768','1797527228229-1797528689383'].map(hosted)
assert(new Set(s.map(r=>r.workload)).size===1)
assert.deepEqual(s.map(r=>r.arm),['control','journal','compact'])
assert.equal(s[2].cursorWritesPerChange,193/20)
const fifty=(delay:number)=>screen(coalesced.filter(r=>r.rate===50 && r.coalesceMs===delay)).weightedPerMillion
const mutationRpc=1.1*(.30+4*.15)
const rawFloor=Number((1+1+6/5+1.1+mutationRpc).toFixed(2))
console.log(JSON.stringify({
  scored:false,allInUSD:null,capacity:null,rawFloor,withIndexes:rawFloor+2,
  s8CursorAndRpc:s[2].cursorWritesPerChange!+mutationRpc,
  fixedResidualCeilingAt50:fifty(0)/fifty(20),
  cold:coldScan(),hours,hosted:s,hostedRatio:s[0].p99/s[2].p99,
  receipts:[false,true].map(candidate=>({candidate,...screen(receipts.filter(r=>r.candidate===candidate))})),
  coalesced:coalesced.map(r=>({rate:r.rate,delay:r.coalesceMs,...screen([r])}))
},null,2))
