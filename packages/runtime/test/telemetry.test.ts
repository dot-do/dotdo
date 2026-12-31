import assert from 'node:assert/strict'
import {test} from 'node:test'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {build} from 'esbuild'
import {Miniflare,type Request,Response} from 'miniflare'
import {sha256,type Route} from 'digital-objects/durable-contract'
import {connect} from '../src/client.ts'
import {validateDefinition,type Space} from '../src/definition.ts'
import {summarizeTrial,type Egress,type Snapshot} from '../src/telemetry-model.ts'
import {posters,start} from './start.ts'

const owner = posters.owners[0]
const scope:Space = {...posters,placement:'weur'}
type Entry = {
  owner:string
  desired:string
  requested:string
  name:string
  route:Route
  telemetry:Omit<Snapshot,'registrySql'>|null
  telemetryHistory:{id:string,epoch:number,ordinal:number}[]
  latestEgress:Egress|null
  egressHistory:Egress[]
  serviceLocation:null
  jurisdiction:null
  retired:{desired:string}[]
}

test('private owner counters, placement intent, cold start and a new physical generation',async t=>{
  const dir = await mkdtemp(join(tmpdir(),'inventory-'))
  const hidden = {...scope,tenant:'hidden'}
  let dev = await start(dir,[scope,hidden],[scope])
  t.after(async()=>{await dev.close();await rm(dir,{recursive:true,force:true})})
  let clerk = connect(dev.url,dev.token)
  const reader = connect(dev.url,dev.read)
  const admin = connect(dev.url,dev.admin)
  await assert.rejects(reader.telemetry(scope,owner),/forbidden/)
  await assert.rejects(clerk.telemetry(hidden,owner),/forbidden/)
  await assert.rejects(clerk.telemetry(scope,'absent'),/unknown_owner/)
  const first = await admin.telemetry(scope,owner)
  assert.ok(first.registrySql && first.registrySql.rowsWritten>0)
  assert.equal(first.egress,null)
  const action = {act:'private-command',key:'private-retry',step:1,id:'private-id',type:'Print',
    data:'{"value":"secret-payload"}',event:'add'}
  const writer = clerk.owner(scope,owner)
  const receipt = await writer.mutate(action)
  assert.deepEqual(await writer.mutate(action),receipt)
  await assert.rejects(writer.mutate({...action,data:'{}'}),/idempotency_conflict/)
  const during = await clerk.telemetry(scope,owner,true)
  assert.equal(during.registrySql,null)
  assert.equal(during.egress?.status,'disabled')
  assert.equal(during.committed.seq,'1')
  assert.equal(during.receipts,1)
  assert.equal(during.pending,1)
  assert.equal(during.oldestPendingAt,(await writer.history())[0].ts)
  assert.ok(during.oldestPendingMs>=0)
  assert.deepEqual([during.usage.attempts,during.usage.commits,during.usage.failures,during.usage.replays],[3,1,1,1])
  assert.equal(during.sql.instance,first.sql.instance)
  assert.ok(during.sql.rowsWritten>first.sql.rowsWritten && during.sql.rowsRead>first.sql.rowsRead)
  assert.ok(during.usage.receiptBytes>0 && during.usage.versionBytes>0)
  const pin = await clerk.sync(scope)
  const after = await admin.telemetry(scope,owner)
  const measured = summarizeTrial([first],[after])
  assert.equal(measured.complete,true)
  assert.equal(measured.receipts,1)
  assert.equal(measured.usage?.attempts,3)
  assert.equal(measured.usage?.commits,1)
  assert.equal(measured.usage?.replays,1)
  assert.equal(measured.usage?.failures,1)
  assert.equal(measured.ownerSql?.rowsWritten,after.sql.rowsWritten-first.sql.rowsWritten)
  const restricted = summarizeTrial([first],[during])
  assert.equal(restricted.complete,false)
  assert.equal(restricted.registrySql,null)
  assert.equal(restricted.pendingAfter,1)
  assert.equal(restricted.oldestObservedMs,during.oldestPendingMs)
  assert.equal(restricted.peakPendingPerWake,1)
  assert.deepEqual(restricted.issues,['registry_unavailable'])
  assert.ok(after.registrySql && after.registrySql.rowsWritten>first.registrySql.rowsWritten)
  assert.equal(after.pending,0)
  assert.equal(after.oldestPendingAt,null)
  assert.equal(after.oldestPendingMs,0)
  assert.equal(after.audited.digest,receipt.digest)
  const listing = async()=> (await clerk.inventory(scope) as Entry[])[0]
  const entry = await listing()
  assert.equal(entry.telemetry?.id,after.id)
  assert.equal(entry.telemetryHistory.length,3)
  assert.equal(entry.latestEgress,null)
  assert.equal(entry.desired,'weur')
  assert.equal(entry.serviceLocation,null)
  assert.equal(entry.jurisdiction,null)
  assert.doesNotMatch(JSON.stringify(entry),/secret-payload|private-command|private-id|private-retry|registrySql/)

  await dev.close()
  dev = await start(dir,[{...scope,placement:'enam'}])
  clerk = connect(dev.url,dev.token)
  const cold = await clerk.telemetry(scope,owner)
  const interrupted = summarizeTrial([after],[cold])
  assert.equal(interrupted.complete,false)
  assert.deepEqual(interrupted.issues,['owner_restarted','registry_restarted'])
  assert.equal(interrupted.ownerSql,null)
  assert.equal(interrupted.usage,null)
  assert.equal(interrupted.registrySql,null)
  assert.equal(interrupted.receipts,0)
  assert.notEqual(cold.sql.instance,after.sql.instance)
  assert.equal(cold.receipts,1)
  assert.equal(cold.usage.commits,0)
  const changed = await listing()
  assert.equal(changed.desired,'weur')
  assert.equal(changed.requested,'enam')
  assert.equal(changed.route.obj,entry.route.obj)
  assert.equal(changed.telemetryHistory.length,4)
  await clerk.restore(scope,{owner,commit:pin.commit,expected:pin.heads[0]})
  const rotated = await listing()
  assert.equal(rotated.retired[0].desired,'weur')
  assert.equal(rotated.desired,'enam')
  assert.notEqual(rotated.route.obj,entry.route.obj)
  assert.notEqual(rotated.name,entry.name)
  assert.equal(rotated.telemetry,null)
  const active = await clerk.telemetry(scope,owner)
  assert.throws(()=>summarizeTrial([cold],[active]),/invalid_telemetry_roster/)
  assert.equal(active.committed.epoch,2)
  assert.equal((await listing()).telemetry?.id,active.id)
})

test('trial counters sum independent owners and bracket shared registry once',async t=>{
  const dir = await mkdtemp(join(tmpdir(),'trial-'))
  const multi:Space = {...scope,order:'vector',owners:['left','right']}
  const dev = await start(dir,[multi])
  t.after(async()=>{await dev.close();await rm(dir,{recursive:true,force:true})})
  const admin = connect(dev.url,dev.admin)
  const before = await Promise.all(multi.owners.map(o=>admin.telemetry(multi,o)))
  await admin.sync(multi)
  const after = await Promise.all(multi.owners.map(o=>admin.telemetry(multi,o)))
  const measured = summarizeTrial(before.toReversed(),after)
  assert.ok(measured.complete && measured.registrySql && measured.ownerSql)
  assert.equal(measured.owners,2)
  assert.equal(measured.ownerSql.rowsRead,after.reduce((n,s,i)=>n+s.sql.rowsRead-before[i].sql.rowsRead,0))
  assert.equal(measured.registrySql.rowsRead,
    Math.max(...after.map(s=>s.registrySql!.rowsRead))-Math.min(...before.map(s=>s.registrySql!.rowsRead)))
  assert.equal(measured.usage?.sample,2)
  assert.throws(()=>summarizeTrial(before,[after[0],after[0]]),/invalid_telemetry_roster/)
  assert.throws(()=>summarizeTrial(before,before),/overlapping_telemetry/)
  assert.throws(()=>summarizeTrial(before,[after[0],{...after[1],sql:{...after[1].sql,rowsRead:-1}}]),/invalid_telemetry_counter/)
  assert.throws(()=>summarizeTrial(before,[after[0],{...after[1],receipts:1}]),/invalid_telemetry_receipts/)
})

// Stand-in for all outbound traffic. This synthetic test never sends a
// request to a live provider. The private replay route exists only here.
const harness = `
import runtime,{Owner,Registry} from '../src/worker.ts'
import {registry} from '../src/registry.ts'
export {Owner,Registry}
export default {
  async fetch(request:Request,env:import('../src/worker.ts').Env) {
    if(new URL(request.url).pathname==='/replay') {
      const {id,registrySql,...sample}=await request.json()
      try { return Response.json(await registry(env).recordSample(sample.committed,sample)) }
      catch(e) {return new Response(e.message,{status:409})}
    }
    return runtime.fetch(request,env)
  }
}
`
const endpoint = 'https://workers.cloudflare.com/cf.json'

test('opt-in egress uses a fixed fresh GET and keeps failures, late duplicates and ingress distinct',async t=>{
  const token = crypto.randomUUID()
  const definition = validateDefinition({spaces:[scope],expires:Date.now()+300_000,principals:[
    {actor:'ops',session:'test',hash:sha256(token),scopes:[scope],operate:true,write:false},
  ]})
  const output = await build({stdin:{contents:harness,resolveDir:import.meta.dirname,loader:'ts'},bundle:true,
    external:['cloudflare:*','node:*'],write:false,format:'esm',platform:'neutral',conditions:['browser'],mainFields:['module','main']})
  const requests:{url:string,method:string,headers:Record<string,string>,body:string}[] = []
  const mf = new Miniflare({script:output.outputFiles[0].text,modules:true,host:'127.0.0.1',port:0,cf:false,
    compatibilityDate:'2026-07-14',compatibilityFlags:['nodejs_compat'],r2Buckets:['INDEX'],
    bindings:{DEFINITION:definition,COLO_URL:endpoint,FAULT_TEST:'local'},
    durableObjects:{REGISTRY:{className:'Registry',useSQLite:true},OWNERS:{className:'Owner',useSQLite:true}},
    async outboundService(req:Request) {
      requests.push({url:req.url,method:req.method,headers:Object.fromEntries(req.headers),body:await req.text()})
      if (requests.length===1) return Response.json({colo:'LHR',ignored:'private-response'})
      if (requests.length===2) return Response.json({colo:'bad'})
      if (requests.length===3) return Response.json({colo:'FOO',padding:'x'.repeat(16384)})
      if (requests.length===4) return new Response('',{status:302,headers:{Location:'https://redirect.invalid/'}})
      return Response.json({colo:'CDG'})
    }})
  t.after(()=>mf.dispose())
  const post = async <T>(op:string,body:object):Promise<T>=>{
    const result = await mf.dispatchFetch('http://test/'+op,{method:'POST',body:JSON.stringify(body),cf:{colo:'ORD'},
      headers:{'content-type':'application/json',authorization:'Bearer '+token,'x-secret':'never-forward'}})
    if (!result.ok) throw Error(await result.text())
    return await result.json() as T
  }
  const sample = (egress=false)=>post<Snapshot>('v1/telemetry',{scope,owner,egress,COLO_URL:'https://malicious.invalid/'})
  const listing = async()=> (await post<Entry[]>('v1/inventory',{scope}))[0]
  const start = await sample()
  assert.equal(start.egress,null)
  assert.equal(requests.length,0)
  const observed = await sample(true)
  assert.equal(requests.length,1)
  assert.equal(observed.ingress.colo,'ORD')
  assert.equal(observed.egress?.colo,'LHR')
  assert.equal((await sample(true)).egress?.status,'unavailable')
  assert.equal((await sample(true)).egress?.status,'unavailable')
  assert.equal((await sample(true)).egress?.status,'unavailable')
  assert.equal((await listing()).latestEgress?.colo,'LHR')
  const recent = await sample(true)
  assert.equal(requests.length,5)
  for (const request of requests) {
    assert.equal(request.url,endpoint)
    assert.equal(request.method,'GET')
    assert.equal(request.body,'')
    assert.equal(request.headers.authorization,undefined)
    assert.equal(request.headers['x-secret'],undefined)
  }
  assert.equal((await post<{id:string}>('replay',observed)).id,observed.id)
  await assert.rejects(post('replay',{...observed,seen:observed.seen+1}),/telemetry_conflict/)
  await assert.rejects(post('replay',{...observed,committed:{...observed.committed,epoch:2}}),/fenced/)
  const entry = await listing()
  assert.equal(entry.telemetry?.id,recent.id)
  assert.equal(entry.telemetryHistory.length,6)
  assert.equal(entry.latestEgress?.colo,'CDG')
  assert.doesNotMatch(JSON.stringify(entry),/private-response|never-forward/)
  for (let i=0;i<32;i++) await sample()
  const now = await listing()
  assert.equal(now.telemetryHistory.length,32)
  assert.equal(now.latestEgress?.colo,'CDG')
  assert.deepEqual(now.egressHistory.map(e=>e.colo),['CDG','LHR'])
  await post('replay',observed)
  const retried = await listing()
  assert.deepEqual(retried.telemetryHistory,now.telemetryHistory)
  assert.deepEqual(retried.egressHistory,now.egressHistory)
  assert.equal(requests.length,5)
})

test('registry telemetryMode (table vs ring vs packed) has exact read parity and lower rowsWritten',async t=>{
  const results = {} as Record<'table'|'ring'|'packed',{
    history:unknown, egress:unknown, latestEgress:unknown,
    tickWrites:number, tickEgressWrites:number, batchWrites:number,
  }>
  const batchHarness = `
import runtime,{Owner,Registry} from '../src/worker.ts'
import {registry} from '../src/registry.ts'
export {Owner,Registry}
export default {
  async fetch(request:Request,env:import('../src/worker.ts').Env) {
    const p = new URL(request.url).pathname
    if (p==='/record') {
      const {route,sample} = await request.json()
      return Response.json(await registry(env).recordSample(route,sample))
    }
    if (p==='/record-batch') {
      const {route,samples} = await request.json()
      return Response.json(await registry(env).recordSamples(route,samples))
    }
    return runtime.fetch(request,env)
  }
}
`
  const output = await build({stdin:{contents:batchHarness,resolveDir:import.meta.dirname,loader:'ts'},bundle:true,
    external:['cloudflare:*','node:*'],write:false,format:'esm',platform:'neutral',conditions:['browser'],mainFields:['module','main']})
  for (const mode of ['table','ring','packed'] as const) {
    const token = crypto.randomUUID()
    const definition = validateDefinition({telemetryMode:mode,spaces:[scope],expires:Date.now()+300_000,principals:[
      {actor:'ops',session:'test',hash:sha256(token),scopes:[scope],operate:true,write:false},
    ]})
    const mf = new Miniflare({script:output.outputFiles[0].text,modules:true,host:'127.0.0.1',port:0,cf:false,
      compatibilityDate:'2026-07-14',compatibilityFlags:['nodejs_compat'],r2Buckets:['INDEX'],
      bindings:{DEFINITION:definition,FAULT_TEST:'local'},
      durableObjects:{REGISTRY:{className:'Registry',useSQLite:true},OWNERS:{className:'Owner',useSQLite:true}}})
    t.after(()=>mf.dispose())
    const post = async <T>(op:string,body:object):Promise<T>=>{
      const result = await mf.dispatchFetch('http://test/'+op,{method:'POST',body:JSON.stringify(body),cf:{colo:'ORD'},
        headers:{'content-type':'application/json',authorization:'Bearer '+token}})
      if (!result.ok) throw Error(await result.text())
      return await result.json() as T
    }
    const base = await post<Snapshot>('v1/telemetry',{scope,owner,egress:false})
    const makeSample = (ordinal:number,seen:number,colo?:string)=>({
      seen,
      committed:base.committed,delivered:base.delivered,audited:base.audited,published:base.published,
      receipts:0,pending:0,backlogCap:base.backlogCap,oldestPendingAt:null,oldestPendingMs:0,deliveryFailures:0,
      sql:{...base.sql,statements:base.sql.statements+ordinal},
      usage:{...base.usage,sample:ordinal},
      ingress:{seen,colo:'ORD'},
      egress:colo?{seen,status:'observed' as const,colo,source:'cf.json' as const}:null,
    })
    // Fill window past 32 samples, including observed egress entries.
    const egressColos = ['LHR','CDG','AMS','FRA']
    let last = await post<{registrySql:{rowsWritten:number}}>('record',{route:base.committed,sample:makeSample(100,1000,'LHR')})
    for (let i=1;i<=38;i++) {
      const colo = i<=3 ? egressColos[i] : undefined
      last = await post<{registrySql:{rowsWritten:number}}>('record',{route:base.committed,sample:makeSample(100+i,1000+i*10,colo)})
    }
    // Measure steady-state single tick (full 32-slot window, no egress).
    const beforeTick = last.registrySql.rowsWritten
    const afterTick = await post<{registrySql:{rowsWritten:number}}>('record',{route:base.committed,sample:makeSample(200,2000)})
    const tickWrites = afterTick.registrySql.rowsWritten - beforeTick
    // Measure steady-state single tick with observed egress (full 32-slot window).
    const afterEgress = await post<{registrySql:{rowsWritten:number}}>('record',{route:base.committed,sample:makeSample(201,2010,'SJC')})
    const tickEgressWrites = afterEgress.registrySql.rowsWritten - afterTick.registrySql.rowsWritten
    // Measure 5-tick batch via recordSamples.
    const batch = Array.from({length:5},(_,i)=>makeSample(210+i,2100+i*10))
    const afterBatch = await post<{registrySql:{rowsWritten:number}}>('record-batch',{route:base.committed,samples:batch})
    const batchWrites = afterBatch.registrySql.rowsWritten - afterEgress.registrySql.rowsWritten
    // Late retry of evicted sample must be ignored without altering history.
    await post('record',{route:base.committed,sample:makeSample(100,1000,'LHR')})
    const entry = (await post<Entry[]>('v1/inventory',{scope}))[0]
    assert.equal(entry.telemetryHistory.length,32)
    assert.equal(entry.latestEgress?.colo,'SJC')
    results[mode] = {
      history:entry.telemetryHistory,egress:entry.egressHistory,latestEgress:entry.latestEgress,
      tickWrites,tickEgressWrites,batchWrites,
    }
  }
  // Exact read parity across all 3 modes (normalize per-instance UUID & initial wall-clock timestamp).
  const normHistory = (h:unknown) => (h as {ordinal:number,seen:number,epoch:number,seq:string,egress:Egress|null,pending:number,oldestPendingMs:number}[])
    .map(({ordinal,seen,epoch,seq,egress,pending,oldestPendingMs})=>({ordinal,seen:ordinal===1?0:seen,epoch,seq,egress,pending,oldestPendingMs}))
  const normEgress = (e:unknown) => (e as {epoch:number,seen:number,colo:string,status:string,source:string}[])
    .map(({epoch,seen,colo,status,source})=>({epoch,seen,colo,status,source}))
  const normLatest = (e:unknown) => {
    if (!e) return null
    const {epoch,seen,colo,status,source} = e as {epoch:number,seen:number,colo:string,status:string,source:string}
    return {epoch,seen,colo,status,source}
  }
  assert.deepEqual(normHistory(results.ring.history),normHistory(results.table.history))
  assert.deepEqual(normHistory(results.packed.history),normHistory(results.table.history))
  assert.deepEqual(normEgress(results.ring.egress),normEgress(results.table.egress))
  assert.deepEqual(normEgress(results.packed.egress),normEgress(results.table.egress))
  assert.deepEqual(normLatest(results.ring.latestEgress),normLatest(results.table.latestEgress))
  assert.deepEqual(normLatest(results.packed.latestEgress),normLatest(results.table.latestEgress))
  // Verify rowsWritten savings!
  assert.ok(results.ring.tickWrites < results.table.tickWrites,`expected ring < table: ${results.ring.tickWrites} vs ${results.table.tickWrites}`)
  assert.ok(results.packed.tickWrites < results.table.tickWrites,`expected packed < table: ${results.packed.tickWrites} vs ${results.table.tickWrites}`)
  assert.equal(results.ring.tickWrites,1)
  assert.equal(results.ring.tickEgressWrites,2)
  assert.equal(results.packed.tickWrites,1)
  assert.equal(results.packed.tickEgressWrites,1)
  assert.equal(results.packed.batchWrites,1)
  t.diagnostic(JSON.stringify({
    table:{tickWrites:results.table.tickWrites,tickEgressWrites:results.table.tickEgressWrites,batchWrites:results.table.batchWrites},
    ring:{tickWrites:results.ring.tickWrites,tickEgressWrites:results.ring.tickEgressWrites,batchWrites:results.ring.batchWrites},
    packed:{tickWrites:results.packed.tickWrites,tickEgressWrites:results.packed.tickEgressWrites,batchWrites:results.packed.batchWrites},
  }))
})
