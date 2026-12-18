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
