import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { readFile, rm, writeFile } from 'node:fs/promises'
import test, {type TestContext} from 'node:test'
import type { Definition } from '../src/definition.ts'
import { gzipSync } from 'node:zlib'

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === './access.ts' && context.parentURL === new URL('./cloud.ts',import.meta.url).href)
      return next('./offline.ts',context)
    return next(specifier,context)
  }
})
const {withPreview,resumeCleanup,cooldown} = await import('./cloud.ts')
hooks.deregister()

// Exercise the same controller against a strict in-process control plane. No
// Wrangler invocation, credential access or external network request is allowed.
function mock(t:TestContext,endurance=false) {
  const trace={
    failures:[] as number[], calls:0, created:'2026-12-17T15:00:00.000Z', bulk:[] as string[][], partial:false, malformed:false, wrongAck:false,
    staleConsumerReads:0,consumerRemovals:0,rejectBucket:false,active:()=>!!(worker || jobs.size || queues.size || consumer || cron || notice),
    state:()=>({consumer,cron,notice,bucket,worker})
  }
  const id = (n:number) => String(n).padStart(32,'0')
  const ok = (result:unknown={}) => Response.json({success:true,result})
  const absent = (code:number) => Response.json({success:false,errors:[{code}]},{status:404})
  const space = {tenant:'sample',env:'preview',ns:'demo.example',branch:'main',variant:'control'}
  let bucket = '', notice = false, worker = false, consumer = false, cron = false
  const objects = new Map<string,Buffer>()
  const queues = new Map<string,string>()
  const jobs = new Map<string,{name:string,id:string}>()
  const responder = async (url:string, req: RequestInit = {}) => {
    if (url.startsWith('https://'+bucket+'.test.workers.dev')) return new Response('forbidden',{status:403})
    assert(url.startsWith('https://api.cloudflare.com/client/v4/accounts/offline/'))
    trace.calls++
    if (trace.failures.length) return new Response(null,{status:trace.failures.shift(),headers:{'retry-after':'1'}})
    const {pathname,searchParams} = new URL(url)
    const path = pathname.replace('/client/v4/accounts/offline','')
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : undefined
    const method = req.method
    if (path==='/workers/subdomain') return ok({subdomain:'test'})
    if (path==='/workers/durable_objects/namespaces')
      return ok(worker ? (endurance?[1,2,3]:[1,2]).map(n=>({script:bucket,id:id(n),use_sqlite:true})) : [])
    if (path.startsWith('/workers/scripts/')) {
      if (path.endsWith('/settings')) return worker ? ok({bindings:[{name:'TRIAL_ID',type:'plain_text',text:bucket}]}) : absent(10007)
      assert(path.startsWith('/workers/scripts/'+bucket))
      if (path.endsWith('/schedules')) { cron = body.length>0; return ok() }
      if (path.endsWith('/subdomain')) return ok()
      if (method==='PUT') {
        assert(req.body instanceof FormData)
        const metadata = JSON.parse(String(req.body.get('metadata')))
        assert.deepEqual(metadata.migrations.steps[0].new_sqlite_classes,
          endurance?['Owner','Registry','Projector']:['Owner','Registry'])
        assert.equal(metadata.limits.cpu_ms,endurance?1000:10000)
        assert(metadata.bindings.some((b:{name:string})=>b.name==='DEFINITION'))
        assert(!worker)
        worker=true
      } else { assert.equal(method,'DELETE'); worker=false }
      return ok()
    }
    if (path==='/r2/buckets') {
      assert(!bucket)
      bucket=body.name
      return ok({name:bucket,creation_date:trace.created})
    }
    if (path.startsWith('/r2/buckets/')) {
      if (!bucket) return absent(10006)
      const base = '/r2/buckets/'+bucket
      assert(path.startsWith(base))
      const key = path.slice(base.length)
      if (key==='/domains/managed') return ok({enabled:false})
      if (key==='/domains/custom') return ok({domains:[]})
      if (key==='/objects') {
        if (method==='DELETE') {
          assert(endurance && !trace.active())
          assert.equal(searchParams.size,0)
          assert(Array.isArray(body) && body.length>0 && body.length<=500 &&
            new Set(body).size===body.length && body.every(name=>objects.has(name)))
          if (trace.wrongAck) return ok(body.map((key,i)=>({key:i?key:'unexpected'})))
          trace.bulk.push(body)
          if (trace.partial && trace.bulk.length===2) {
            for (const name of body.slice(0,7)) objects.delete(name)
            return Response.json({success:false,result:null,errors:[{code:10000}]})
          }
          for (const name of body) objects.delete(name)
          return ok(body.map(key=>({key})).reverse())
        }
        assert.equal(method,'GET')
        const prefix=searchParams.get('prefix')??''
        const files=[...objects].filter(([k])=>k.startsWith(prefix))
          .map(([k,v])=>({key:k,etag:'e'+v.length,size:v.length,last_modified:'now'}))
        if (!endurance) return ok(files)
        assert.equal(searchParams.get('per_page'),'1000')
        const cursor=searchParams.get('cursor')
        const offset=cursor?Number(Buffer.from(cursor,'base64').toString()):0
        const more=files.length>offset+1000
        return Response.json({success:true,result:files.slice(offset,offset+1000),result_info:{
          is_truncated:more,per_page:1000,cursor:more && !trace.malformed ?
            Buffer.from(String(offset+1000)).toString('base64'):undefined}})
      }
      if (key.startsWith('/objects/')) {
        const name = key.slice(9)
        if (method==='GET') return new Response(new Uint8Array(objects.get(name)!))
        if (method==='PUT') {
          assert(!objects.has(name))
          objects.set(name,Buffer.from(req.body as Uint8Array))
        }
        else { assert.equal(method,'DELETE'); assert(objects.delete(name)) }
        return ok()
      }
      assert.equal(key,'')
      if (trace.rejectBucket && method==='DELETE') return Response.json({success:false,
        errors:[{code:10008,message:'private '+bucket}]},{status:409})
      if (method==='DELETE') { assert(!objects.size && !trace.active()); bucket=''; return ok() }
      return ok({name:bucket,creation_date:trace.created})
    }
    if (path.startsWith('/pipelines/v1/')) {
      const [,kind,uid] = path.split('/').slice(2)
      const item = jobs.get(kind)
      if (method==='POST') {
        if (kind==='streams') assert.equal(body.http.enabled,false)
        if (kind==='sinks') {
          assert.equal(body.config.bucket,bucket)
          assert.equal(body.config.path,'inbox')
          assert.equal(body.config.credentials.access_key_id,'simulated-key')
        }
        const job = {...body,id:id(jobs.size+5)}
        jobs.set(kind,job)
        return ok(job)
      }
      if (!uid) return ok(item ? [item] : [])
      assert.equal(uid,item?.id)
      if (method==='DELETE') { jobs.delete(kind); return ok() }
      return ok({...item,status:'running'})
    }
    if (path==='/queues') {
      if (method==='POST') {
        const queue_id = id(queues.size+10)
        queues.set(queue_id,body.queue_name)
        return ok({...body,queue_id})
      }
      return ok([...queues].map(([queue_id,queue_name])=>({queue_id,queue_name})))
    }
    if (path.includes('/consumers')) {
      if (method==='POST') {
        assert.equal(body.dead_letter_queue,bucket+'-dlq')
        assert(!consumer)
        consumer=true
      } else if (method==='DELETE') { assert(consumer); consumer=false; trace.consumerRemovals++ }
      if (method==='GET' && !consumer && trace.staleConsumerReads>0) {
        trace.staleConsumerReads--
        return ok([{consumer_id:id(99),type:'worker',script:bucket}])
      }
      return ok(consumer ? [{consumer_id:id(99),type:'worker',script:bucket}] : [])
    }
    if (path.startsWith('/event_notifications/')) {
      if (method==='PUT') { assert.equal(body.rules[0].prefix,'inbox/'); notice=true; return ok() }
      if (method==='DELETE') { assert.deepEqual(body.ruleIds,['only']); notice=false; return ok() }
      return notice ? ok({queueId:'00000000-0000-0000-0000-000000000011',queueName:bucket+'-queue',rules:[{prefix:'inbox/',ruleId:'only',description:bucket}]}) : absent(11015)
    }
    if (path.startsWith('/queues/')) {
      assert.equal(method,'DELETE')
      assert(queues.delete(path.split('/').at(-1)!))
      return ok()
    }
    throw Error('unrecognized offline endpoint')
  }
  t.mock.method(globalThis,'fetch',responder)
  return {objects,queues,trace,space}
}

test('control plane refreshes one read and waits on rate limits only for cleanup',async t=>{
  const {trace,space}=mock(t)
  let receipt=''
  const plan:Definition={spaces:[{...space,order:'strict',owners:['a']}],expires:Date.now()+150000,
    principals:[{actor:'x',session:'s',hash:'a'.repeat(64),write:true,operate:true,scopes:[space]}]}
  assert.equal(cooldown(null),301000)
  assert.equal(cooldown('3'),4000)
  assert.equal(cooldown(new Date(9000).toUTCString(),1000),9000)
  let rateAt=0
  await assert.rejects(withPreview(plan,async ctx=>{
    receipt=ctx.receipt
    const calls=trace.calls
    trace.failures.push(401)
    assert.deepEqual(await ctx.list(),[])
    assert.equal(trace.calls,calls+2)
    rateAt=Date.now()
    trace.failures.push(429)
    await ctx.list()
  }),/controller HTTP 429/)
  assert(Date.now()-rateAt>=2000)
  const report=JSON.parse(await readFile(receipt,'utf8'))
  const refresh=report.events.filter((e:string)=>e.includes('control plane session refreshed'))
  assert.equal(refresh.length,1)
  assert.match(refresh[0],/control plane session refreshed in \d+ ms$/)
  assert(report.verified && report.cleanup.bucket && report.requests===trace.calls)
  await rm(receipt)
})

test('isolated preview handles pause, replay and callback failure with verified cleanup', async t => {
  const {objects,trace,space}=mock(t)
  let receipt=''
  await assert.rejects(withPreview({spaces:[{...space,order:'strict',owners:['a']}],expires:Date.now()+150000,
    principals:[{actor:'x',session:'s',hash:'a'.repeat(64),write:true,operate:true,scopes:[space]}]},async ctx=>{
      receipt = ctx.receipt
      assert(!trace.state().consumer && !trace.state().cron && trace.state().notice)
      await ctx.start()
      assert(trace.state().consumer && trace.state().cron)
      trace.staleConsumerReads=2
      await ctx.stop()
      assert.equal(trace.consumerRemovals,1)
      assert.equal(trace.staleConsumerReads,0)
      assert(!trace.state().consumer && !trace.state().cron)
      const key='inbox/synthetic.json.gz'
      const bytes=gzipSync('example')
      objects.set(key,bytes)
      assert.deepEqual(await ctx.read(key),bytes)
      const oversized='inbox/oversized.json'
      objects.set(oversized,Buffer.alloc((8<<20)+1))
      await assert.rejects(ctx.read(oversized),/sink byte limit/)
      objects.delete(oversized)
      await assert.rejects(ctx.read('../other'))
      await assert.rejects(ctx.removeFault(key))
      const restore=await ctx.quarantine(key)
      assert.equal(objects.size,0)
      await restore()
      assert.deepEqual(await ctx.read(key),bytes)
      await assert.rejects(ctx.quarantine(key))
      await ctx.removeFault(await ctx.inject('wrong schema'))
      assert.equal((await ctx.list()).length,1)
      await ctx.start()
      throw Error('pilot interrupted')
    }), /pilot interrupted/)
  assert(!objects.size && !trace.state().bucket && !trace.active() && !trace.bulk.length)
  const evidence = await readFile(receipt,'utf8')
  assert(!evidence.includes('simulated-'))
  const report = JSON.parse(evidence)
  assert(report.verified && report.cleanup.bucket && report.cleanup.worker && report.cleanup.classes)
  assert(report.requests < 150)
  await rm(receipt)
})

const endurance=(minutes=72):Definition=>{
  const scope={tenant:'synthetic',env:'preview',ns:'window.bench.example',branch:'main',variant:'control'}
  return {spaces:[{...scope,order:'strict',owners:['one']}],expires:Date.now()+minutes*60_000,projectors:1,
    principals:[{actor:'x',session:'s',hash:'a'.repeat(64),write:true,operate:true,scopes:[scope]}]}
}
function fill(objects:Map<string,Buffer>,n:number) {
  for (let i=0;i<n;i++) {
    const h=i.toString(16).padStart(64,'0')
    const key=i<1005 ? 'inbox/file-'+i+'.json.gz' : i%2 ? 'docs/'+h+'.parquet':'audit/'+h+'.json'
    objects.set(key,Buffer.from('abc'))
  }
}
const proof=async (receipt:string)=>JSON.parse(await readFile(receipt,'utf8'))

test('only an explicitly authorized single-owner synthetic endurance profile gets extended time',async t=>{
  const {trace}=mock(t,true)
  const callback=async()=>{assert.fail('unexpected setup')}
  await assert.rejects(withPreview(endurance(),callback),/1–30 minute/)
  await assert.rejects(withPreview(endurance(74),callback,'endurance'),/1–73 minute/)
  await assert.rejects(withPreview(endurance(15),callback,'endurance-hour'),/authorization too short/)
  await assert.rejects(withPreview({...endurance(),projectors:4},callback,'endurance'),/single-owner/)
  const other=endurance()
  other.spaces[0].order='vector'
  other.spaces[0].owners.push('two')
  await assert.rejects(withPreview(other,callback,'endurance'),/single-owner/)
  const wrong=endurance()
  wrong.spaces[0].tenant=wrong.principals[0].scopes[0].tenant='other'
  await assert.rejects(withPreview(wrong,callback,'endurance'),/single-owner/)
  assert.equal(trace.calls,0)
})

test('endurance accounts every object and deletes exact keys only after disarming',async t=>{
  const {trace,objects}=mock(t,true)
  const expected:string[]=[]
  const path=await withPreview(endurance(),async ctx=>{
    t.after(()=>rm(ctx.receipt,{force:true}))
    await ctx.start()
    fill(objects,1107)
    expected.push(...objects.keys())
    assert.equal((await ctx.list()).length,1005)
    await assert.rejects(ctx.inject('payload'),/faults disabled/)
    await assert.rejects(ctx.removeFault(expected[0]),/faults disabled/)
    await assert.rejects(ctx.quarantine(expected[0]),/faults disabled/)
    assert(trace.active())
    return ctx.receipt
  },'endurance')
  const report=await proof(path)
  assert.equal(report.profile,'endurance')
  assert(report.verified && report.cleanup.worker && report.cleanup.queue && report.cleanup.bucket)
  assert(!trace.active() && !trace.state().bucket && !objects.size)
  assert.deepEqual(trace.bulk.map(p=>p.length),[500,500,107])
  assert.deepEqual(trace.bulk.flat(),expected.sort())
  assert.equal(report.counts.objectsDeleted,1107)
  assert.equal(report.counts.objectBytes,3321)
  assert.equal(report.requests,trace.calls)
  assert.equal(report.events.filter((e:string)=>e.includes('confirmed exact page')).length,3)
  assert(!JSON.stringify(report).includes('simulated-'))
  await assert.rejects(resumeCleanup(path),/completed receipt/)
})

test('partial HTTP 200 failure resumes without double counting or admitting replacement objects',async t=>{
  const {trace,objects,queues}=mock(t,true)
  let path=''
  trace.partial=true
  await assert.rejects(withPreview(endurance(),async ctx=>{
    path=ctx.receipt
    t.after(()=>rm(path,{force:true}))
    fill(objects,1107)
  },'endurance'),/cleanup incomplete: bucket/)
  assert.equal(objects.size,600)
  const pending=await proof(path)
  assert(pending.purge.pending && !pending.verified)
  assert.equal(pending.counts.objectsDeleted,500)
  const old=trace.created
  trace.created='2026-12-17T16:00:00.000Z'
  await assert.rejects(resumeCleanup(path),/cleanup incomplete: bucket/)
  trace.created=old
  trace.wrongAck=true
  await assert.rejects(resumeCleanup(path),/cleanup incomplete: bucket/)
  trace.wrongAck=false
  queues.set('a'.repeat(32),trace.state().bucket+'-queue')
  await assert.rejects(resumeCleanup(path),/cleanup incomplete: bucket/)
  queues.clear()
  const extra='inbox/replaced.json'
  objects.set(extra,Buffer.from('abc'))
  await assert.rejects(resumeCleanup(path),/cleanup incomplete: bucket/)
  objects.delete(extra)
  assert.equal(trace.bulk.length,2)
  await resumeCleanup(path)
  const report=await proof(path)
  assert(report.verified && report.cleanup.bucket && !objects.size)
  assert.deepEqual(trace.bulk.map(p=>p.length),[500,500,500,100])
  assert.equal(report.counts.objectsReconciled,7)
  assert.equal(report.counts.objectsConfirmed,1100)
  assert.equal(report.counts.objectsDeleted,1107)
  assert.equal(report.counts.objectBytes,3321)
  assert.equal(report.requests,trace.calls)
})

test('endurance enumerates every page before deletion and caps inventory at 12000',async t=>{
  const {trace,objects}=mock(t,true)
  let path=''
  await assert.rejects(withPreview(endurance(),async ctx=>{
    path=ctx.receipt
    t.after(()=>rm(path,{force:true}))
    fill(objects,1101)
    objects.set('unrelated-file',Buffer.from('x'))
  },'endurance'),/cleanup incomplete: bucket/)
  assert(!trace.bulk.length)
  objects.delete('unrelated-file')
  trace.malformed=true
  await assert.rejects(resumeCleanup(path),/cleanup incomplete: bucket/)
  trace.malformed=false
  fill(objects,12001)
  await assert.rejects(resumeCleanup(path),/cleanup incomplete: bucket/)
  assert(!trace.bulk.length)
  objects.delete([...objects.keys()].at(-1)!)
  await resumeCleanup(path)
  const report=await proof(path)
  assert(report.verified && !objects.size && trace.bulk.length===24)
  assert.equal(report.counts.objectsDeleted,12000)
  assert.equal(report.counts.objectBytes,36000)
  assert(report.requests<1400)
})

test('a failed empty bucket removal reports only its sanitized R2 status and can resume',async t=>{
  const {trace,objects}=mock(t,true)
  let path=''
  trace.rejectBucket=true
  await assert.rejects(withPreview(endurance(14),async ctx=>{
    path=ctx.receipt
    t.after(()=>rm(path,{force:true}))
    fill(objects,8)
  },'endurance'),/cleanup incomplete: bucket DELETE r2 HTTP 409 code 10008/)
  const state=await proof(path)
  assert.deepEqual(state.failures,['bucket DELETE r2 HTTP 409 code 10008'])
  assert.equal(state.counts.objectsConfirmed,8)
  assert(!state.verified && !objects.size && trace.state().bucket)
  trace.rejectBucket=false
  await resumeCleanup(path)
  assert((await proof(path)).verified && !trace.state().bucket)
  assert.equal(trace.bulk.length,1)
})

test('hourly calls are reserved before dispatch and cleanup preserves the window and inventory',async t=>{
  const {trace,objects}=mock(t,true)
  let path=''
  await assert.rejects(withPreview(endurance(),async ctx=>{
    path=ctx.receipt
    t.after(()=>rm(path,{force:true}))
    fill(objects,400)
    assert.equal((await ctx.list()).length,400)
    fill(objects,401)
    await assert.rejects(ctx.list(),/sink roll limit/)
    const read=()=>ctx.read('inbox/file-0.json.gz')
    const tick=Date.now()
    const clock=t.mock.method(Date,'now',()=>tick)
    try {
      while (trace.calls<1100) await read()
      await assert.rejects(read(),/five-minute limit/)
      assert.equal(trace.calls,1100)
      clock.mock.mockImplementation(()=>tick+300001)
      while (trace.calls<1200) await read()
      await assert.rejects(read(),/controller request limit/)
      assert.equal(trace.calls,1200)
    } finally { clock.mock.restore() }
    const state=await proof(path)
    assert.equal(state.hourlyCalls.length,1200)
    assert.equal(state.counts.peakRolls,400)
    objects.set('unexpected-key',Buffer.from('unrelated'))
  },'endurance-hour'),/cleanup incomplete: bucket/)
  const saved=await proof(path)
  assert.equal(saved.counts.beforeCleanup,1200)
  assert.equal(saved.requests,trace.calls)
  assert(!trace.bulk.length)
  objects.delete('unexpected-key')
  const before=trace.calls
  await writeFile(path,JSON.stringify({...saved,hourlyCalls:saved.hourlyCalls.slice(1)}))
  await assert.rejects(resumeCleanup(path),/invalid hourly controller receipt/)
  assert.equal(trace.calls,before)
  await writeFile(path,JSON.stringify({...saved,requests:1879}))
  await assert.rejects(resumeCleanup(path),/cleanup incomplete: bucket/)
  assert.equal(trace.calls,before+1)
  assert.equal((await proof(path)).requests,1880)
  assert(!trace.bulk.length && trace.state().bucket)
})

test('endurance reserves cleanup calls and persists the total limit across retries',async t=>{
  const {trace,objects}=mock(t,true)
  let path=''
  await assert.rejects(withPreview(endurance(),async ctx=>{
    path=ctx.receipt
    t.after(()=>rm(path,{force:true}))
    objects.set('inbox/example.json',Buffer.from('abc'))
    while (trace.calls<720) await ctx.read('inbox/example.json')
    await assert.rejects(ctx.read('inbox/example.json'),/controller request limit/)
    assert.equal(trace.calls,720)
    assert.equal((await proof(path)).requests,720)
    objects.set('unrecognized',Buffer.from('x'))
  },'endurance'),/cleanup incomplete: bucket/)
  assert(trace.calls>720 && trace.calls<1400)
  // Simulate an exhausted receipt in this offline mock only.
  const previous=await proof(path)
  await writeFile(path,JSON.stringify({...previous,requests:1399}))
  const before=trace.calls
  await assert.rejects(resumeCleanup(path),/cleanup incomplete: bucket/)
  assert.equal(trace.calls,before+1)
  assert.equal((await proof(path)).requests,1400)
  await assert.rejects(resumeCleanup(path),/cleanup incomplete: bucket/)
  assert.equal(trace.calls,before+1)
  assert(!trace.bulk.length && trace.state().bucket)
})
