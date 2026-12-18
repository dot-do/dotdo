import assert from 'node:assert/strict'
import {mkdtemp,readdir,readFile,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {parseArgs} from 'node:util'
import {gzipSync} from 'node:zlib'
import {scopeKey,type Receipt} from 'digital-objects/durable-contract'
import {connect,type Input} from '../src/client.ts'
import {identity,type Space} from '../src/definition.ts'
import {bundleWorker,local} from '../src/local.ts'
import {summarizeTrial} from '../src/telemetry-model.ts'
import {digest,runTrial} from './driver.ts'

type Client = ReturnType<typeof connect>
type Waiting = {
  cmd:Input
  ready:number
  resolve:(receipt:Receipt)=>void
  reject:(error:unknown)=>void
}
type Dispatch = {
  owner:string
  replay:boolean
  actions:string[]
  ready:number[]
  sent:number
  received?:number
}

function distribution(values:number[]) {
  const sorted=values.toSorted((a,b)=>a-b)
  const rank=(p:number)=>sorted[Math.ceil(sorted.length*p)-1]??null
  return {n:values.length,p50:rank(.5),p95:rank(.95),p99:rank(.99),max:rank(1)}
}

// The driver still controls arrivals, independent per-key dependencies,
// verification and negative access probes. Coalesce only work it has released.
function admission(remote:Client,space:Space,batch:boolean,ageMs:number) {
  const eligible=Math.max(4,2*space.owners.length)/space.owners.length
  const waiting=new Map<string,{items:Waiting[],timer:ReturnType<typeof setTimeout>}>()
  const submitted=new Set<string>()
  const calls:Dispatch[]=[]
  async function send(owner:string,items:Waiting[],replay:boolean) {
    const commands=items.map(i=>i.cmd)
    const record:Dispatch={owner,actions:commands.map(c=>c.act),ready:items.map(i=>i.ready),sent:Date.now(),replay}
    calls.push(record)
    try {
      const api=remote.owner(identity(space),owner)
      const receipts=batch ? await api.mutateBatch(commands,1) : [await api.mutate(commands[0],1)]
      record.received=Date.now()
      assert.equal(receipts.length,commands.length)
      for (const [i,r] of receipts.entries()) assert.equal(r.act,commands[i].act)
      items.forEach((item,i)=>item.resolve(receipts[i]))
    } catch (err) { items.forEach(item=>item.reject(err)) }
  }
  function flush(owner:string) {
    const group=waiting.get(owner)
    if (!group) return
    clearTimeout(group.timer)
    waiting.delete(owner)
    void send(owner,group.items,false)
  }
  const client:Client = {...remote,owner(scope,owner) {
    const api=remote.owner(scope,owner)
    return {...api,mutate(cmd,generation=1) {
      assert.equal(scopeKey(scope),scopeKey(space))
      assert.equal(generation,1)
      return new Promise<Receipt>((resolve,reject)=>{
        const replay=submitted.has(cmd.act)
        submitted.add(cmd.act)
        const item={cmd,ready:Date.now(),resolve,reject}
        // Replays always exercise the wire separately and are never counted
        // as a new mutation. No client-side receipt cache is used.
        if (!batch || replay) {
          void send(owner,[item],replay)
          return
        }
        let group=waiting.get(owner)
        if (!group) {
          group={items:[],timer:setTimeout(()=>flush(owner),ageMs)}
          waiting.set(owner,group)
        }
        group.items.push(item)
        if (group.items.length===eligible) flush(owner)
      })
    }}
  }}
  return {client,calls}
}

function endpoints(trial:Awaited<ReturnType<typeof runTrial>>,calls:Dispatch[]) {
  const primary=calls.filter(c=>!c.replay)
  const samples=new Map(trial.samples.map(s=>[s.receipt?.act,s]))
  const readyToWire:number[]=[], arrivalToWire:number[]=[], firstToQuery:number[]=[], firstToBoth:number[]=[]
  const attempts=new Set<string>()
  for (const call of primary) {
    let first=Infinity,query=0,sink=0
    for (const [i,act] of call.actions.entries()) {
      assert(!attempts.has(act),'repeated initial dispatch')
      attempts.add(act)
      const sample=samples.get(act)
      assert(sample?.queryMs && sample.sinkObservedMs && sample.commitRowMs && call.received)
      assert(sample.commitRowMs>=call.sent-5 && sample.commitRowMs<=call.received+5,'commit outside wire call')
      first=Math.min(first,sample.scheduled)
      query=Math.max(query,sample.queryMs)
      sink=Math.max(sink,sample.sinkObservedMs)
      readyToWire.push(call.sent-call.ready[i])
      arrivalToWire.push(call.sent-sample.scheduled)
    }
    firstToQuery.push(query-first)
    firstToBoth.push(Math.max(query,sink)-first)
  }
  assert.equal(attempts.size,trial.verified)
  // A rejected arm can stop after a nonmultiple of ten. Action zero
  // is replayed, so even its partial evidence must remain inspectable.
  const replays=Math.ceil(trial.offered/10)
  assert.equal(calls.length-primary.length,replays)
  assert.equal(trial.meters.retries,replays)
  assert.equal(trial.meters.mutationAttempts,trial.offered+replays)
  assert.ok(trial.meters.successfulCompactions && trial.cuts.at(-1)?.compact)
  assert.equal(trial.shadow?.owners,trial.fixed.owners)
  assert.equal(trial.finalPending,0)
  return {
    writeCalls:calls.length,initialCalls:primary.length,replayCalls:calls.length-primary.length,
    meanGroupSize:attempts.size/primary.length,maxGroupSize:Math.max(...primary.map(c=>c.actions.length)),
    readyToWire:distribution(readyToWire),arrivalToWire:distribution(arrivalToWire),
    arrivalToQuery:trial.timings.arrivalToQuery,commitToQuery:trial.timings.commitToQuery,
    firstToQuery:distribution(firstToQuery),firstToQueryAndSink:distribution(firstToBoth),
  }
}

const profiles=[
  {owners:1,rate:80,seconds:2.5},
  {owners:10,rate:200,seconds:2},
  {owners:100,rate:200,seconds:5},
]
const {values}=parseArgs({options:{
  run:{type:'boolean'},owners:{type:'string',default:'all'},'batch-first':{type:'boolean'},
  'age-ms':{type:'string',default:'55'},'half-rate':{type:'boolean'},
}})
if (!values.run) throw Error('Local workerd screens require --run')
const profilesToRun=profiles.filter(p=>values.owners==='all' || String(p.owners)===values.owners)
const ageMs=Number(values['age-ms'])
assert(profilesToRun.length && Number.isInteger(ageMs) && ageMs>=1 && ageMs<=100)
const suite='batch-'+Date.now()+'-'+crypto.randomUUID().slice(0,8)
const bundle=await bundleWorker()
const revision={worker:digest(bundle),driver:digest(await readFile(join(import.meta.dirname,'driver.ts'))),
  screen:digest(await readFile(import.meta.filename))}

async function arm(profile:typeof profiles[number],batch:boolean) {
  const {owners,rate,seconds}=profile
  const mode=batch?'batch':'single'
  const id=suite+'-'+owners+'-'+mode
  const space:Space={tenant:'isolated',env:'local',ns:'bench.example/shop',branch:'main',variant:'trial',
    order:owners===1?'strict':'vector',owners:Array.from({length:owners},(_,i)=>'writer-'+i)}
  const token=crypto.randomUUID()
  const auth={actor:'writer',session:'bench',hash:digest(token),scopes:[space],write:true,operate:true}
  const dir=await mkdtemp(join(tmpdir(),id+'-'))
  let dev:Awaited<ReturnType<typeof local>>|undefined
  try {
    const deadline=AbortSignal.timeout(20_000)
    dev=await local(dir,{batch,intake:'scan',spaces:[space],principals:[auth],expires:Date.now()+20_000},0,false,bundle)
    const traffic={requests:0,bytes:0,writeRequests:0,writeBytes:0}
    const remote=connect(dev.url,token,async (url,init)=>{
      const write=/\/v1\/(?:mutate|batch)$/.test(String(url))
      const bytes=Buffer.byteLength(String(init?.body??''))
      traffic.requests++
      traffic.bytes+=bytes
      if (write) {traffic.writeRequests++;traffic.writeBytes+=bytes}
      return fetch(url,{...init,signal:init?.signal ? AbortSignal.any([deadline,init.signal]) : deadline})
    })
    const take=async()=>{
      const result=[]
      for (let i=0;i<owners;i+=8) result.push(...await Promise.all(
        space.owners.slice(i,i+8).map(o=>remote.telemetry(identity(space),o))))
      return result
    }
    const archive=async()=>{
      const root=join(dir,'archive')
      const names=(await readdir(root)).filter(k=>k.endsWith('.ndjson'))
      return Promise.all(names.map(async key=>({key,bytes:await readFile(join(root,key))})))
    }
    const {client,calls}=admission(remote,space,batch,ageMs)
    const before=await take()
    const trial=await runTrial({id,client,space,archive,rate,seconds,intervalMs:500})
    // Keep the driver's independent evidence even for a rejected or partial
    // arm. Never turn a failed telemetry check into a successful comparison.
    const failures=[...trial.failures]
    let after:typeof before=[]
    let timing:ReturnType<typeof endpoints>|null=null
    let counters:ReturnType<typeof summarizeTrial>|null=null
    try {
      after=await take()
      deadline.throwIfAborted()
      counters=summarizeTrial(before,after)
      assert(counters.complete,counters.issues.join(','))
      if (trial.exact && trial.offered) {
        timing=endpoints(trial,calls)
        assert.equal(traffic.writeRequests,calls.length)
        assert.equal(counters.receipts,trial.verified)
        assert.equal(counters.usage?.replays,trial.meters.retries)
        assert.equal(counters.usage?.commits,trial.verified)
        assert.equal(counters.usage?.attempts,trial.meters.mutationAttempts)
        assert((timing.arrivalToWire.max??Infinity)<=250,'dispatch exceeded 250 ms')
      }
    } catch (e) {
      failures.push({stage:'batch evidence',at:Date.now(),message:String(e).slice(0,250)})
    }
    const pass=trial.pass && !failures.length && !!timing && !!counters?.complete
    const summary={id,mode,owners,rate,seconds,ageMs,workload:trial.workloadHash,pass,scored:false,
      offered:trial.offered,verified:trial.verified,verifiedPerSecond:trial.ratesIncludingVerification.verified,
      missedTicks:trial.meters.missedTicks,publicationMs:distribution(trial.cuts.map(c=>c.published-c.start)),
      pending:trial.oldestPendingMs,elapsedMs:trial.elapsedMs,failures,timing,traffic,counters}
    const report={revision,summary,calls,before,after,trial}
    const file=join(tmpdir(),id+'.json.gz')
    await writeFile(file,gzipSync(JSON.stringify(report)),{flag:'wx',mode:0o600})
    console.log(JSON.stringify({file,...summary}))
    return summary
  } finally {
    await dev?.close()
    await rm(dir,{recursive:true,force:true})
  }
}

console.log(JSON.stringify({suite,revision}))
for (const full of profilesToRun) {
  const profile=values['half-rate']?{...full,rate:full.rate/2,seconds:full.seconds*2}:full
  // Each local workerd and temporary directory is closed before the next arm.
  const first=await arm(profile,!!values['batch-first'])
  const second=await arm(profile,!values['batch-first'])
  assert.equal(first.workload,second.workload)
  if (!first.pass || !second.pass) process.exitCode=1
}
