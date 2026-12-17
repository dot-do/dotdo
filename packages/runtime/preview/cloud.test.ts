import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { readFile, rm } from 'node:fs/promises'
import test from 'node:test'
import { gzipSync } from 'node:zlib'

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === './access.ts' && context.parentURL === new URL('./cloud.ts',import.meta.url).href)
      return next('./offline.ts',context)
    return next(specifier,context)
  }
})
const {withPreview} = await import('./cloud.ts')
hooks.deregister()

// Exercise the same controller against a strict in-process control plane. No
// Wrangler invocation, credential access or external network request is allowed.
test('isolated preview handles pause, replay and callback failure with verified cleanup', async t => {
  const id = (n:number) => String(n).padStart(32,'0')
  const ok = (result:unknown={}) => Response.json({success:true,result})
  const absent = (code:number) => Response.json({success:false,errors:[{code}]},{status:404})
  const space = {tenant:'sample',env:'preview',ns:'demo.example',branch:'main',variant:'control'}
  let bucket = '', notice = false, worker = false, consumer = false, cron = false
  let receipt = ''
  const objects = new Map<string,Buffer>()
  const queues = new Map<string,string>()
  const jobs = new Map<string,{name:string,id:string}>()
  const responder = async (url:string, req: RequestInit = {}) => {
    if (url.startsWith('https://'+bucket+'.test.workers.dev')) return new Response('forbidden',{status:403})
    assert(url.startsWith('https://api.cloudflare.com/client/v4/accounts/offline/'))
    const {pathname,searchParams} = new URL(url)
    const path = pathname.replace('/client/v4/accounts/offline','')
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : undefined
    const method = req.method
    if (path==='/workers/subdomain') return ok({subdomain:'test'})
    if (path==='/workers/durable_objects/namespaces')
      return ok(worker ? [1,2].map(n=>({script:bucket,id:id(n),use_sqlite:true})) : [])
    if (path.startsWith('/workers/scripts/')) {
      if (path.endsWith('/settings')) return worker ? ok({bindings:[{name:'TRIAL_ID',type:'plain_text',text:bucket}]}) : absent(10007)
      assert(path.startsWith('/workers/scripts/'+bucket))
      if (path.endsWith('/schedules')) { cron = body.length>0; return ok() }
      if (path.endsWith('/subdomain')) return ok()
      if (method==='PUT') {
        assert(req.body instanceof FormData)
        const metadata = JSON.parse(String(req.body.get('metadata')))
        assert.deepEqual(metadata.migrations.steps[0].new_sqlite_classes,['Owner','Registry'])
        assert(metadata.bindings.some((b:{name:string})=>b.name==='DEFINITION'))
        assert(!worker)
        worker=true
      } else { assert.equal(method,'DELETE'); worker=false }
      return ok()
    }
    if (path==='/r2/buckets') {
      assert(!bucket)
      bucket=body.name
      return ok({name:bucket,creation_date:'now'})
    }
    if (path.startsWith('/r2/buckets/')) {
      if (!bucket) return absent(10006)
      const base = '/r2/buckets/'+bucket
      assert(path.startsWith(base))
      const key = path.slice(base.length)
      if (key==='/domains/managed') return ok({enabled:false})
      if (key==='/domains/custom') return ok({domains:[]})
      if (key==='/objects') return ok([...objects].filter(([k])=>k.startsWith(searchParams.get('prefix') ?? ''))
        .map(([k,v])=>({key:k,etag:'e'+v.length,size:v.length,last_modified:'now'})))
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
      if (method==='DELETE') { assert(!objects.size && !worker && !jobs.size); bucket=''; return ok() }
      return ok({name:bucket,creation_date:'now'})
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
      } else if (method==='DELETE') { assert(consumer); consumer=false }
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
  await assert.rejects(withPreview({spaces:[{...space,order:'strict',owners:['a']}],expires:Date.now()+150000,
    principals:[{actor:'x',session:'s',hash:'a'.repeat(64),write:true,operate:true,scopes:[space]}]},async ctx=>{
      receipt = ctx.receipt
      assert(!consumer && !cron && notice)
      await ctx.start()
      assert(consumer && cron)
      await ctx.stop()
      assert(!consumer && !cron)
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
  assert(!objects.size && !bucket && !queues.size && !jobs.size && !worker && !cron && !consumer && !notice)
  const evidence = await readFile(receipt,'utf8')
  assert(!evidence.includes('simulated-'))
  const report = JSON.parse(evidence)
  assert(report.verified && report.cleanup.bucket && report.cleanup.worker && report.cleanup.classes)
  assert(report.requests < 150)
  await rm(receipt)
})
