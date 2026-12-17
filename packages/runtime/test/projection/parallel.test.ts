import assert from 'node:assert/strict'
import {test, type TestContext} from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {Miniflare} from 'miniflare'
import {canonical, sha256, type Head, type Version} from 'digital-objects/durable-contract'
import {Projection, type Bucket, type Query, type ParallelReads} from '../../src/projection/index.ts'
import {shard} from '../../src/projection/model.ts'
import {runPartition} from '../../src/projection/parts.ts'
import {writer, type Space} from '../../src/definition.ts'
import {command, evidence, expected, keys, probes} from '../../bench/driver.ts'
import {auditHistory} from '../oracle/history.ts'
import {dataset,link,next,repo,scope,source} from './fixtures.ts'

async function buckets(t:TestContext) {
  const mf = new Miniflare({host:'127.0.0.1',port:0,cf:false,modules:true,compatibilityDate:'2026-07-14',
    script:'export default {}',r2Buckets:['CONTROL','INDEX','COMPACT']})
  t.after(()=>mf.dispose())
  return [await mf.getR2Bucket('CONTROL'),await mf.getR2Bucket('INDEX'),await mf.getR2Bucket('COMPACT')]
}

// Count actual Miniflare R2 requests independently of the reader's meter.
function observed(bucket:Bucket, reorder=false) {
  const stats = {gets:0,bytes:0,active:0,peak:0}
  const view:Bucket = {
    put:bucket.put.bind(bucket),
    get:(async (...args:Parameters<Bucket['get']>)=>{
      stats.gets++
      stats.peak = Math.max(stats.peak,++stats.active)
      try {
        if (reorder && stats.gets%2===0) await delay(3)
        const file = await bucket.get(...args)
        if (file && 'arrayBuffer' in file) stats.bytes += args[1]?.range.length ?? file.size
        return file
      } finally { stats.active-- }
    }) as Bucket['get']
  }
  return {view,stats}
}

const scans:Query[] = [
  {kind:'where',where:{}}, {kind:'outgoing'}, {kind:'incoming',target:dataset},
  {kind:'incoming',target:dataset,verb:'uses'}, {kind:'point',id:'04567'},
]

test('large row-group ranges coalesce without fetching skipped point bytes',async t=>{
  const [bucket] = await buckets(t)
  const baseline = new Projection(bucket)
  let head = source('a')
  const rows:Version[] = []
  for (let i=0;i<8192;i++) {
    const row = next(head,{id:String(i).padStart(5,'0'),rels:[link(dataset)],content:head.digest.repeat(6)})
    rows.push(row)
    head = row
  }
  const pin = await baseline.publish(scope,[head],rows)
  for (const query of scans) {
    const control = await baseline.query([scope],query)
    const {view,stats} = observed(bucket)
    const fast = new Projection(view,{parallelReads:4})
    const answer = await fast.query([scope],query,{asOf:[pin.commit],maxBytes:control.stats.bytes})
    assert.deepEqual(answer.pins,control.pins)
    assert.deepEqual(answer.rows,control.rows)
    assert.equal(stats.gets,answer.stats.reads)
    assert.equal(stats.bytes,answer.stats.bytes)
    assert.equal(stats.bytes,control.stats.bytes)
    if (query.kind==='point') {
      assert.equal(answer.rows.length,1)
      assert.equal(answer.stats.ranges,2)
    } else {
      assert.equal(answer.rows.length,8192)
      const target = query.kind==='incoming' && query.verb ? 8 : 10
      assert(control.stats.reads>=target*stats.gets)
    }
    await assert.rejects(fast.query([scope],query,{maxBytes:stats.bytes-1}),/budget/)
    t.diagnostic(JSON.stringify({query,baseline:control.stats.reads,candidate:answer.stats.reads,bytes:answer.stats.bytes}))
  }
})

test('shard pruning keeps normalized targets, every later overwrite and lagged reverse removals',async t=>{
  const [bucket] = await buckets(t)
  const {view,stats} = observed(bucket,true)
  const baseline = new Projection(bucket)
  const candidate = new Projection(view,{buckets:16,parallelReads:8})
  const ids = new Map<number,string>()
  for (let i=0;ids.size<16;i++) ids.set(shard(String(i),16),String(i))
  let prior = source('author')
  const pins = []
  const changed = ids.get(0)!
  const url = 'https://SCHEMA.org.ai:443/Dataset'
  for (let cut=0;cut<4;cut++) {
    const delta:Version[] = []
    for (const [stripe,id] of ids) {
      const data = JSON.stringify({value:cut*16+stripe, ...(cut===0 && {old:true})})
      const rels = cut===0 ? [link(url),link(repo+'-old')] : [link('opaque-'+cut)]
      if (cut===2 && stripe===0) rels.push(link(url,1),link(repo+'/issues'))
      const row = next(prior,{id,data,rels})
      delta.push(row)
      prior=row
    }
    pins.push(await candidate.publish(scope,[prior],delta,{reverse:cut===0}))
  }
  const exact = async (query:Query) => {
    const original = await baseline.query([scope],query)
    const result = await candidate.query([scope],query)
    assert.deepEqual(result.rows,original.rows)
    assert.deepEqual(result.pins,original.pins)
    return {n:result.rows.length,before:original.stats.reads,after:result.stats.reads}
  }
  const selective = await exact({kind:'where',where:{value:63}})
  const hot = await exact({kind:'incoming',target:dataset})
  assert.equal(selective.n,1)
  assert.equal(hot.n,15)
  assert(selective.before>=10*selective.after)
  assert(hot.before>=10*hot.after)
  assert.equal((await exact({kind:'where',where:{old:true}})).n,0)
  assert.equal((await exact({kind:'incoming',target:dataset,includeDeleted:true})).n,16)
  assert.equal((await exact({kind:'incoming',target:repo,match:'base'})).n,1)
  assert.equal((await exact({kind:'incoming',target:'github.com',match:'domain'})).n,17)
  assert.equal((await exact({kind:'incoming',target:'opaque-2'})).n,16)
  assert.equal((await exact({kind:'outgoing',id:changed})).n,5)
  assert.equal((await exact({kind:'point',type:'Print',id:changed})).n,1)
  assert.equal(stats.peak,8)
  assert.equal(stats.active,0)
  t.diagnostic(JSON.stringify({selective,hot,peak:stats.peak}))
  const compact = await candidate.publish(scope,[prior],[],{compact:true,reverse:false})
  assert.equal((await exact({kind:'incoming',target:dataset})).n,15)
  assert.equal((await exact({kind:'where',where:{old:true}})).n,0)
  await candidate.compactReverse(scope)
  const query:Query = {kind:'incoming',target:dataset}
  const old = await candidate.query([scope],query,{asOf:[pins[0].commit]})
  assert.equal(old.rows.length,16)
  assert.equal(old.stats.indexedScopes,0)
  assert.equal((await candidate.query([scope],query,{asOf:[compact.commit]})).rows.length,15)
  const restore = next(source('author',scope,2),{id:changed,data:'{"old":true}'})
  await candidate.publish(scope,[restore],[restore])
  assert.equal((await exact(query)).n,0)
  assert.equal((await exact({kind:'where',where:{old:true}})).n,1)
  await assert.rejects(candidate.query([scope],query,{atLeast:[prior]}),/not covered/)
  assert.equal((await candidate.query([scope],query,{asOf:[pins[3].commit]})).rows.length,15)
})

test('legacy and new runs coexist, tombstones win on slow base reads and failed GETs drain',async t=>{
  const [bucket] = await buckets(t)
  const {view,stats} = observed(bucket,true)
  const original = new Projection(bucket)
  const app = new Projection(view,{parallelReads:4})
  assert.throws(()=>new Projection(bucket,{parallelReads:2 as ParallelReads}),/invalid read concurrency/)
  const a = next(source('a'),{data:'{"tier":1}',rels:[link(dataset)]})
  const b = next(source('b'),{id:a.id,type:'Buyer',data:'{"tier":"1"}'})
  const base = await original.publish(scope,[a,b],[a,b])
  const c = next(a,{deleted:1,data:'',rels:[link(dataset,1)]})
  await app.publish(scope,[c,b],[c],{reverse:false})
  const query:Query = {kind:'where',where:{tier:1}}
  assert.equal((await app.query([scope],query)).rows.length,0)
  assert.equal((await app.query([scope],{kind:'point',id:a.id})).rows.length,1)
  assert.equal((await app.query([scope],{kind:'incoming',target:dataset})).rows.length,0)
  assert.equal((await app.query([scope],query,{asOf:[base.commit]})).rows.length,1)
  assert.equal((await app.query([scope],{kind:'where',where:{tier:'1'}})).rows.length,1)
  const all:Query = {kind:'where',where:{}}
  const cost = (await app.query([scope],all)).stats.bytes
  const before = stats.bytes
  await assert.rejects(app.query([scope],all,{maxBytes:cost-1}),/budget/)
  assert(stats.bytes-before<cost)
  assert.equal(stats.active,0)
  const docs = await bucket.list({prefix:'docs/'})
  await bucket.delete(docs.objects[0].key)
  await assert.rejects(app.query([scope],query),/missing or changed/)
  assert.equal(stats.active,0)
})

test('a projector cannot supply a false negative filter even with a self-consistent descriptor',async t=>{
  const [bucket] = await buckets(t)
  const app = new Projection(bucket,{parallelReads:8,projectors:{count:1,async run(job) {
    const product = await runPartition(bucket,job,'local')
    product.docs[0].bloom1='0'
    const {meter,digest,...descriptor}=product
    return {...descriptor,meter,digest:sha256(canonical(descriptor))}
  }}})
  const row = next(source('only'))
  await assert.rejects(app.publish(scope,[row],[row]),/untrusted projection summary/)
  await assert.rejects(app.pin(scope),/unpublished scope/)
})

test('six public workload probes at 1, 10 and 100 owners through compaction and deferred reverse reads',async t=>{
  const [control,index,compact] = await buckets(t)
  for (const owners of [1,10,100]) {
    const space:Space = {...scope,ns:'test.invalid/'+owners,order:owners===1?'strict':'vector',
      owners:Array.from({length:owners},(_,i)=>'owner-'+i)}
    const ids = keys(space,Math.max(4,2*owners))
    const metrics = []
    for (const [parallelReads,stripes,bucket] of [[1,16,control],[8,16,index],[8,1,compact]] as const) {
      const meter = {owners,parallelReads,stripes,reads:0,bytes:0,ranges:0,putBytes:0,peak:0}
      const {view,stats} = observed(bucket)
      const publisher = new Projection(bucket,{parallelReads,buckets:stripes,projectors:{count:1,run:job=>runPartition(bucket,job,'local')},
        onProjection(m) {meter.putBytes+=m.coordinator.putBytes+m.partitions[0].putBytes}})
      const reader = new Projection(view,{parallelReads})
      const heads = new Map<string,Head>(space.owners.map(o=>[o,source(o,space)]))
      const history:Version[] = []
      for (let phase=0;phase<5;phase++) {
        const delta:Version[] = []
        for (let i=0;i<ids.length;i++) {
          const input = command(phase*ids.length+i,ids)
          const {id,type,content='',data='',deleted=0,event} = input
          const owner = writer(space,type,id)
          const rels = deleted ? [dataset,repo].map(ref=>({verb:'about',ref,deleted:1 as const})) : input.rels
          const row = next(heads.get(owner)!,{id,type,content,data,deleted,event,rels})
          delta.push(row)
          heads.set(owner,row)
        }
        history.push(...delta)
        const vector = [...heads.values()]
        const pin = await publisher.publish(space,vector,delta,{compact:phase===3,reverse:phase!==2})
        const truth = expected(auditHistory(vector,history),ids[0])
        for (const [i,q] of probes(ids[0]).entries()) {
          const answer = await reader.query([space],q,{asOf:[pin.commit]})
          assert.deepEqual(answer.pins,[pin])
          assert.equal(evidence(answer.rows),truth[i])
          meter.reads+=answer.stats.reads
          meter.bytes+=answer.stats.bytes
          meter.ranges+=answer.stats.ranges
        }
      }
      assert.equal(stats.gets,meter.reads)
      assert.equal(stats.bytes,meter.bytes)
      assert(stats.peak<=parallelReads)
      meter.peak=stats.peak
      metrics.push(meter)
    }
    t.diagnostic(JSON.stringify(metrics))
  }
})
