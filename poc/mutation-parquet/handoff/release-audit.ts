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
  const ok=last==='verified teardown' && (scenario==='acceptance'
    ? stages.includes('independent sink and shadow parity') && stages.includes('rollback, continuing writes and restoration verified')
    : scenario==='branches'?stages.includes('branch history and pinned graph verified'):result?.pass===true && result.exact===true)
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
