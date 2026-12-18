import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import fs from 'node:fs/promises'
import {registerHooks,syncBuiltinESMExports} from 'node:module'
import {basename} from 'node:path'
import test from 'node:test'
import {analyze} from '../bench/cost.ts'
import {admission} from './limits.ts'
import {captureEndurance,confirmEndurance,measured} from './usage.ts'

const digest=(value:string)=>createHash('sha256').update(value).digest('hex')
const seed='0123456789abcdef76543210'
const worker='dotdo-trial-'+seed
const hex=(n:number)=>String(n).padStart(32,'0')
const iso=(n:number)=>new Date(n).toISOString()
const names=['queue','dlq','sinks','streams','pipelines']
const created=Object.fromEntries(names.map((kind,i)=>[kind,{id:hex(i+1),name:i<2 ? worker+'-'+kind:'dd_'+seed+'_'+kind}]))

function fixture(seconds=3600) {
  const profile=admission(seconds)
  const begin=Date.now()-(seconds+2400)*1000
  const end=begin+(seconds+65)*1000
  const started=iso(begin)
  const revision={dotdo:'1'.repeat(40),primitives:'2'.repeat(40),driver:digest('d'),runner:digest('r'),
    sustained:digest('s'),bundle:digest('b')}
  const variant=seconds===120?'compact':'control'
  const stats={requests:2+seconds*1.1,mutations:seconds*1.1,bytes:3540,queryBytes:70,queryReads:16,retries:0}
  stats.requests=Math.round(stats.requests)
  stats.mutations=Math.round(stats.mutations)
  const campaignId='test'
  const fixed={format:'pipeline',owners:1,projectors:1,order:'strict',ownersHash:digest('["writer-0"]'),
    intervalMs:15000,offerSeconds:seconds,maxOffered:seconds,maxCalls:profile.limits.clientRequests,
    maxArchiveBytes:64<<20,maxEvidenceBytes:512<<20}
  const result={id:'hosted-'+variant+'-'+seconds+'-'+begin,variant,campaignId,startedAt:iso(begin+5000),
    sha256:digest('evidence'),revision,rate:1,seconds,workloadHash:digest(JSON.stringify(fixed)),fixed,
    scored:false,verified:seconds,offered:seconds,accepted:seconds,pass:false,exact:true,p99Ms:46000,cuts:16,
    backlogStable:true,evidenceBytes:1<<20,http:stats,sql:{complete:false,issues:['owner_restarted']},
    failures:[{stage:'freshness',messageSHA256:digest('lag')}],
    observerProcessCpuMicros:{system:10,user:77},meters:{calls:seconds+2,archiveBytes:2000,archiveReads:4,
      archiveLists:9,retries:seconds/10,compactions:2},
    replay:{pin:{heads:[{owner:'writer-0',obj:digest('object')}]}}}
  const pilot={scenario:'endurance-'+variant,...profile,started,campaignId,dotdo:revision.dotdo,
    primitives:revision.primitives,stats,events:[
      {stage:'started',time:started,details:{limits:profile.limits}},
      {stage:'preview ready',time:iso(begin+3000),details:{name:worker,revision}},
      {stage:'bounded window',time:iso(end-2000),details:result},
      {stage:'verified teardown',time:iso(end+50),details:{passed:false}}]}
  const state={account:'Semantics.dev',profile:'endurance',seed,
    ...(seconds===3600 && {hourlyCalls:Array.from({length:700},(_,i)=>begin+1000+i*5000)}),
    started:iso(begin+500),expires:begin+profile.limits.seconds*1000,verified:iso(end),
    counts:{objectsDeleted:1100,objectsConfirmed:1093,objectsReconciled:7,objectBytes:50000,
      beforeCleanup:700,anonymousRequests:1,...(seconds===3600 && {peakRolls:2})},
    purge:{count:1100,bytes:50000,remaining:digest('[]')},requests:810,bytesRead:2000,
    namespaces:[hex(11),hex(12),hex(13)],failures:[],
    created:{...created,bucket:{name:worker,created:iso(begin+1000)},worker:{name:worker}},
    cleanup:Object.fromEntries([...names,'bucket','worker','classes','consumer','cron','notifications'].map(k=>[k,true])),
    events:['timed bundle '+revision.bundle,'begin endurance cleanup starting','done cleanup verified']}
  const pilotText=JSON.stringify(pilot),stateText=JSON.stringify(state)
  return {time:String(begin),pilotText,stateText,pilot,state,archive:captureEndurance(pilotText,stateText)}
}

test('two minutes and one hour share the exact admission and never become a complete price',()=>{
  for (const seconds of [120,3600]) {
    const {archive,pilot}=fixture(seconds)
    const report=analyze(archive)
    assert('envelope' in report)
    assert.equal(report.envelope.scenario.workerCpuMs,pilot.meters.workerRequests*1000)
    assert(Math.abs(report.envelope.pilotRateUSD-pilot.estimatedUSD)<1e-10)
    assert.equal(report.observed.sustained?.verified,seconds)
    assert.equal(report.observed.sustained?.sql,null)
    assert.equal(report.rejected,true)
    assert.equal(report.teardownVerified,true)
    assert.equal(report.prices.lines.find(x=>x.meter==='r2B')!.quantity,20)
    assert.equal(report.prices.lines.find(x=>x.meter==='r2A')!.quantity,9)
    assert.equal(report.prices.lines.find(x=>x.meter==='jsonSinkGB')!.quantity,null)
    assert.equal(report.conditionalSubtotalPerMillionVerifiedUSD,null)
    assert.equal(report.prices.allInUSD,null)
    assert.equal(report.prices.scoreEligible,false)
    assert(!JSON.stringify(archive).includes(seed))
    assert(!JSON.stringify(archive).includes(digest('object')))
    const bounded=(a:typeof archive)=>a.events[2].details as {fixed:{projectors:number},revision:{bundle:string}}
    const changes:Array<(a:typeof archive)=>unknown>=[
      a=>delete a.inventory.profile,a=>a.inventory.cleanup.worker=false,
      a=>a.inventory.namespaceHashes.pop(),a=>a.inventory.expires++,
      a=>a.inventory.counts.beforeCleanup=a.limits.controllerRequests+1,
      a=>a.inventory.controlRequests=a.limits.controllerRequests+681,
      a=>a.inventory.bytesRead++,
      a=>a.inventory.purge.pending={page:[]},a=>a.limits.cpuMs=10000,
      a=>a.inventory.counts.objectsConfirmed++,a=>a.stats.requests++,
      a=>bounded(a).fixed.projectors=4,a=>bounded(a).revision.bundle=digest('other'),
    ]
    for (const change of changes) {
      const invalid=structuredClone(archive)
      change(invalid)
      assert.throws(()=>confirmEndurance(invalid))
      assert.throws(()=>analyze(invalid))
    }
  }
})

test('hourly evidence needs a complete bounded call timeline and roll counts',()=>{
  const {archive}=fixture()
  const inv=archive.inventory
  const at=Date.parse(inv.started)
  inv.controlRequests=1880
  inv.counts.beforeCleanup=1200
  inv.hourlyCalls=Array.from({length:1200},(_,i)=>at+Math.floor(i/1100)*300001)
  confirmEndurance(archive)
  const changes:Array<(a:typeof inv)=>unknown>=[
    a=>a.hourlyCalls!.pop(),a=>a.hourlyCalls![1100]=at+300000,
    a=>a.hourlyCalls![0]=at-1,a=>a.hourlyCalls![1199]=a.expires,
    a=>delete a.hourlyCalls,a=>a.counts.peakRolls=401,a=>a.counts.peakRolls=1
  ]
  for(const change of changes) {
    const copy=structuredClone(archive)
    change(copy.inventory)
    assert.throws(()=>confirmEndurance(copy))
  }
})

test('empty groups remain unknown, explicit zero is distinct and conflicting dimensions are refused',()=>{
  const r2=[{dimensions:{actionType:'PutObject',actionStatus:'userError'},sum:{requests:6}}]
  const usage=measured({r2,queue:[{sum:{billableOperations:2}}],dlq:[{sum:{billableOperations:0}}],
    worker:[],calls0:[{sum:{requests:0}}],usage0:[{sum:{duration:.5,rowsRead:0,rowsWritten:2}}]},1)
  assert.equal(usage.r2A,null)
  assert.equal(usage.r2B,null)
  assert.equal(usage.queueOps,2)
  assert.equal(usage.workerRequests,null)
  assert.equal(usage.doRequests,0)
  assert.equal(usage.doGBSeconds,.5)
  assert.equal(usage.sqlReads,0)
  assert.throws(()=>measured({r2:[...r2,...r2]},1),/duplicate/)
})

test('offline capture, scoped GraphQL diagnostics and archive pricing use one matching evidence set',async t=>{
  const {time,pilotText,stateText,pilot,state}=fixture()
  const memory=new Map<string,string>([['dotdo-pilot-'+time+'.json',pilotText],['dotdo-preview-'+seed+'.json',stateText]])
  const inputs=process.argv
  const hook=registerHooks({
    resolve(specifier,context,next) {
      if (specifier==='./access.ts' && context.parentURL?.includes('/preview/meters.ts')) return next('./offline.ts',context)
      return next(specifier,context)
    },
  })
  const reader=t.mock.method(fs,'readFile',async(path:string)=>{
    const bytes=memory.get(basename(path))
    assert(bytes,'unexpected read '+basename(path))
    return bytes
  })
  const writer=t.mock.method(fs,'writeFile',async(path:string,bytes:string)=>{
    memory.set(basename(path),bytes)
  })
  syncBuiltinESMExports()
  t.after(()=>{
    reader.mock.restore()
    writer.mock.restore()
    syncBuiltinESMExports()
    process.argv=inputs
    hook.deregister()
  })
  t.mock.method(console,'log',()=>{})
  const queries:string[]=[]
  let limited=false
  t.mock.method(globalThis,'fetch',async(url:string,init:RequestInit)=>{
    assert.equal(url,'https://api.cloudflare.com/client/v4/graphql')
    assert.equal(init.redirect,'error')
    const {query,variables}=JSON.parse(String(init.body))
    assert.equal(variables.a,'offline')
    assert(Date.parse(variables.u)-Date.parse(variables.s)<=3*3600000)
    assert(query.includes(worker) || [...state.namespaces,...names.map(k=>created[k].id)].some(s=>query.includes(s)))
    queries.push(query)
    if (limited) return new Response('rate limited',{status:429})
    const rows=query.includes('dimensions{scriptName}') ?
      [{dimensions:{scriptName:worker},sum:{requests:46,errors:0,cpuTimeUs:222}}] :
      query.includes('r2OperationsAdaptive') ? [
        {dimensions:{actionType:'ListObjects',actionStatus:'success'},sum:{requests:10}},
        {dimensions:{actionType:'GetObject',actionStatus:'userError'},sum:{requests:10}}] :
      query.includes('queueId:"'+created.queue.id+'"') ? [{sum:{billableOperations:5}}] :
      query.includes('pipelinesOperator') ? [{sum:{bytesIn:0,recordsIn:0}}] :
      query.includes('pipelinesSink') ? [{sum:{bytesWritten:850,uncompressedBytesWritten:2000}}] :
      query.includes('durableObjectsPeriodic') && !query.includes(state.namespaces[2]) ?
        [{sum:{rowsRead:14,rowsWritten:4,duration:.63}}] : []
    return Response.json({data:{viewer:{accounts:[{r:rows}]}}})
  })
  const cli=async(path:string,...args:string[])=>{
    process.argv=[inputs[0],path,...args]
    return import(path+'?offline-'+crypto.randomUUID())
  }
  const capture='../../../poc/mutation-parquet/handoff/capture.ts'
  const meter=(flag=true)=>cli('./meters.ts','--semantics',seed,time,...(flag?['--diagnose']:[]))
  await cli(capture,time,seed)
  const key='pilot-'+time+'.json'
  const archive=JSON.parse(memory.get(key)!)
  await assert.rejects(meter(false),/diagnose/)
  memory.set(key,JSON.stringify({...archive,limits:{...archive.limits,rate:100}}))
  await assert.rejects(meter(),/artifact mismatch/)
  assert.equal(queries.length,0)
  memory.set(key,JSON.stringify(archive))
  await meter()
  assert.equal(queries.length,16)
  assert(queries.some(q=>q.includes('dimensions{scriptName}') && !q.includes('cpuTimeUs')))
  const reportFile=[...memory.keys()].find(k=>k.startsWith('dotdo-meters-'))!
  const read=reportFile.slice(-18,-5)
  await cli('../../../poc/mutation-parquet/handoff/usage.ts',time,read)
  const result=JSON.parse(memory.get('usage-'+time+'-'+read+'.json')!)
  assert.equal(result.usage.workerRequests,null)
  assert.equal(result.diagnostics.workerGrouped.sums[0].requests,46)
  assert.equal(result.usage.sqlWrites,null)
  assert.equal(result.usage.queueOps,null)
  assert.equal(result.usage.r2A,10)
  assert.equal(result.usage.r2B,null)
  assert.equal(result.usage.jsonSinkGB,2e-6)
  assert.equal(result.usage.transformGB,null)
  assert.equal(result.eligible,false)
  const conflict=structuredClone(result)
  conflict.usage.r2A=conflict.rows.r2[0].sum.requests=4
  const priced=analyze(archive,conflict)
  const line=priced.prices.lines.find(x=>x.meter==='r2A')
  assert.equal(line?.quantity,9)
  assert.equal(line?.basis,'conditional')
  assert(priced.prices.missing.includes('r2A'))
  const tampered=structuredClone(result)
  tampered.usage.workerRequests=46
  assert.throws(()=>analyze(archive,tampered),/unsupported usage/)
  limited=true
  await meter()
  assert.equal(queries.length,17)
  const stopped=JSON.parse([...memory.entries()].filter(([k])=>k.startsWith('dotdo-meters-')).at(-1)![1])
  assert.equal(stopped.requests,1)
  assert.equal(analyze(archive,stopped).prices.scopedSubtotalUSD,null)
  assert.equal(stopped.unknown.length,Object.keys(stopped.usage).length)
  const ordinary={...pilot,scenario:'compact',limits:{seconds:900},events:[
    {stage:'preview ready',time:pilot.started,details:{name:worker}},
    {stage:'workload failure',time:pilot.started,details:{previous:'preview ready',digest:digest('pilot timeout'),reason:'pilot timeout'}},
    {stage:'rejected',time:pilot.started,details:{message:'cleanup pending receipt /private/tmp/test'}}]}
  memory.set('dotdo-pilot-'+time+'.json',JSON.stringify(ordinary))
  memory.set('dotdo-preview-'+seed+'.json',JSON.stringify({...state,profile:undefined}))
  await cli(capture,time,seed)
  const legacy=JSON.parse(memory.get(key)!)
  assert.deepEqual(legacy.events[1].details,ordinary.events[1].details)
  assert.equal(legacy.events[2].details.message,'cleanup pending')
})
