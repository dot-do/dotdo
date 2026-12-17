import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test,type TestContext} from 'node:test'
import {Miniflare} from 'miniflare'
import type {Head,Version} from 'digital-objects/durable-contract'
import {connect} from '../../src/client.ts'
import {writer, type Space} from '../../src/definition.ts'
import {Projection, type Bucket, type Query} from '../../src/projection/index.ts'
import {querySession, type SessionResult} from '../../src/projection/session.ts'
import {runPartition} from '../../src/projection/parts.ts'
import {command,evidence,expected,keys,probes} from '../../bench/driver.ts'
import {auditHistory} from '../oracle/history.ts'
import {posters,start} from '../start.ts'
import {dataset,link,next,repo,scope,source} from './fixtures.ts'

function meter({answers,stats}:SessionResult) {
  for (const key of ['reads','ranges','bytes','metadataBytes','footerBytes'] as const) {
    assert.equal(answers.reduce((n,a)=>n+a.stats[key],0),stats[key])
  }
  assert.equal(stats.answerBytes,answers.reduce((n,a)=>n+Buffer.byteLength(JSON.stringify(a)),0))
  assert.equal(stats.rows,answers.reduce((n,a)=>n+a.rows.length,0))
  assert.equal(stats.hits,stats.logicalReads-stats.reads)
  assert(stats.bytes<=stats.logicalBytes)
}

test('one authorized workerd request binds six complete answers to the same historical vector',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dotdo-session-'))
  const variant={...posters,variant:'B'}, hidden={...posters,tenant:'other'}
  const grants=[posters,variant]
  const dev=await start(dir,[...grants,hidden],grants)
  t.after(async()=>{await dev.close();await rm(dir,{recursive:true,force:true})})
  const admin=connect(dev.url,dev.admin)
  let requests=0
  const reader=connect(dev.url,dev.read,async (url,init)=>{
    requests++
    return fetch(url,init)
  })
  const queries=probes('same')
  const pins=[]
  for (const space of [...grants,hidden]) {
    await admin.owner(space,'posters').mutate({type:'Post',id:'same',key:'seed',act:'seed',event:'edit',
      step:0,data:JSON.stringify({tier:1,side:space.variant}),rels:[link(dataset),link(repo)]})
    pins.push(await admin.sync(space))
  }
  const asOf=pins.slice(0,2).map(p=>p.commit)
  const result=await reader.querySession(grants,queries,{asOf})
  assert.equal(requests,1)
  assert.equal(result.answers.length,6)
  meter(result)
  for (const [i,answer] of result.answers.entries()) {
    const independent=await reader.query(grants,queries[i],{asOf})
    assert.deepEqual(answer.pins,pins.slice(0,2))
    assert.deepEqual(answer.rows,independent.rows)
  }
  await assert.rejects(reader.querySession([posters,hidden],queries,{asOf:[asOf[0],pins[2].commit]}),/forbidden/)
  // Archive the hidden head so the hash resolves to an actual foreign file.
  await admin.sync(hidden,{compact:true})
  await assert.rejects(reader.querySession(grants,queries,{asOf:[asOf[0],pins[2].commit]}),/invalid manifest or scope/)
  await assert.rejects(reader.querySession(grants,queries,{asOf:asOf.slice(1)}),/incomplete asOf/)
  await assert.rejects(reader.querySession(grants,queries,{asOf:undefined!}),/incomplete asOf/)
  await assert.rejects(reader.querySession(grants,[],{asOf}),/invalid_session_size/)
  await assert.rejects(reader.querySession(grants,[...queries,...queries],{asOf}),/invalid_session_size/)
  await assert.rejects(reader.querySession(grants,[queries[0],{kind:'unsupported'} as unknown as Query],{asOf}),/invalid query kind/)
  const owner=admin.owner(posters,'posters')
  const receipt=await owner.mutate({type:'Post',id:'same',key:'drop',act:'drop',event:'delete',step:0,deleted:1})
  const current=await admin.sync(posters,{reverse:false})
  await assert.rejects(reader.querySession(grants,queries,{asOf,atLeast:[receipt]}),/not covered/)
  await admin.setReadPin(posters,'incoming',asOf[0],null)
  assert.equal((await reader.query([posters],queries[3])).rows.length,1)
  const explicit=await reader.querySession([posters],queries,{asOf:[current.commit],atLeast:[receipt]})
  assert.equal(explicit.answers[3].rows.length,0)
  await admin.setReadPin(posters,'incoming',null,asOf[0])
  const request={owner:'posters',expected:current.heads[0],commit:asOf[0]}
  await assert.rejects(admin.restore(posters,{...request,stopAfter:'published'}),/injected_published/)
  const [pending]=await admin.inventory(posters) as {restore:{result:{commit:string}}}[]
  await assert.rejects(reader.querySession([posters],queries,{asOf:[pending.restore.result.commit]}),/restore_in_progress/)
  assert.deepEqual((await reader.querySession(grants,queries,{asOf})).answers.map(a=>a.rows),result.answers.map(a=>a.rows))
  await admin.restore(posters,request)
})

async function local(t:TestContext) {
  const mf=new Miniflare({host:'127.0.0.1',port:0,cf:false,modules:true,compatibilityDate:'2026-07-14',
    script:'export default {}',r2Buckets:['INDEX']})
  t.after(()=>mf.dispose())
  return mf.getR2Bucket('INDEX')
}

test('contained ranges are charged once, caps apply across probes and a new request sees missing bytes',async t=>{
  const bucket=await local(t)
  const app=new Projection(bucket,{parallelReads:4})
  const space:Space={...scope,owners:['a'],order:'strict'}
  const rows:Version[]=[]
  let head=source('a')
  for (let i=0;i<1024;i++) {
    const row=next(head,{id:String(i).padStart(4,'0'),content:head.digest.repeat(6),rels:[link(dataset)]})
    rows.push(row)
    head=row
  }
  const pin=await app.publish(space,[head],rows)
  const asOf=[pin.commit]
  const queries:Query[]=[{kind:'where',where:{}},{kind:'point',id:'0388'},{kind:'where',where:{price:1}}]
  const full=await app.query([space],queries[0],{asOf})
  const result=await querySession(bucket,[space],queries,{asOf,maxBytes:full.stats.bytes},4)
  meter(result)
  assert.equal(result.stats.bytes,full.stats.bytes)
  assert.equal(result.stats.reads,2)
  assert.equal(result.answers[1].stats.reads,0)
  assert.equal(result.answers[1].rows[0].digest,rows[388].digest)
  assert.deepEqual(result.answers[2].rows,full.rows)
  assert.equal(result.stats.logicalReads,7)
  const outgoing:Query={kind:'outgoing'}
  const links=await app.query([space],outgoing,{asOf})
  await assert.rejects(querySession(bucket,[space],[queries[0],outgoing],
    {asOf,maxBytes:Math.max(full.stats.bytes,links.stats.bytes)}),/budget/)
  await assert.rejects(querySession(bucket,[space],queries,{asOf,maxBytes:33<<20}),/invalid_session_budget/)
  await assert.rejects(querySession(bucket,[{...space,owners:['a','b']}],queries,{asOf}),/incomplete roster/)
  const [part]=(await bucket.list({prefix:'docs/'})).objects
  await bucket.delete(part.key)
  await assert.rejects(querySession(bucket,[space],[outgoing,...queries],{asOf}),/unavailable/)
})

test('response limits count repeated answers even when every later read is cached',async t=>{
  const bucket=await local(t)
  const app=new Projection(bucket)
  const space:Space={...scope,owners:['a'],order:'strict'}
  const row=next(source('a'),{content:'x'.repeat((1<<20)+100)})
  const pin=await app.publish(space,[row],[row])
  const queries:Query[]=Array.from({length:8},()=>({kind:'point',id:row.id}))
  const options={asOf:[pin.commit]}
  const one=await querySession(bucket,[space],queries.slice(0,1),options)
  assert.equal(one.answers[0].rows[0].digest,row.digest)
  await assert.rejects(querySession(bucket,[space],queries,options),/response budget/)
})

test('five complete six-probe sessions match the 100-owner model on 16 shards and one shard',async t=>{
  for (const stripes of [16,1]) {
    const bucket=await local(t)
    const space:Space={...scope,ns:'test.invalid/100',order:'vector',
      owners:Array.from({length:100},(_,i)=>'owner-'+i)}
    const ids=keys(space,200)
    const writerApp=new Projection(bucket,{buckets:stripes,parallelReads:8,
      projectors:{count:1,run:job=>runPartition(bucket,job,'local')}})
    let gets=0,bytes=0
    const observed:Bucket={
      put:bucket.put.bind(bucket),
      get:(async (...args:Parameters<Bucket['get']>)=>{
        gets++
        const data=await bucket.get(...args)
        if (data && 'arrayBuffer' in data) bytes+=args[1]?.range.length??data.size
        return data
      }) as Bucket['get']
    }
    const heads=new Map<string,Head>(space.owners.map(o=>[o,source(o,space)]))
    const history:Version[]=[]
    const totals={stripes,reads:0,bytes:0,logicalReads:0,logicalBytes:0,answerBytes:0,peak:0}
    const cuts=[]
    for (let phase=0;phase<5;phase++) {
      const delta:Version[]=[]
      for (let i=0;i<ids.length;i++) {
        const input=command(phase*ids.length+i,ids)
        const {id,type,content='',data='',deleted=0,event}=input
        const owner=writer(space,type,id)
        const rels=deleted ? [dataset,repo].map(ref=>({verb:'about',ref,deleted:1 as const})) : input.rels
        const row=next(heads.get(owner)!,{id,type,content,data,deleted,event,rels})
        delta.push(row)
        heads.set(owner,row)
      }
      history.push(...delta)
      const vector=[...heads.values()]
      const pin=await writerApp.publish(space,vector,delta,{compact:phase===3,reverse:phase!==2})
      const result=await querySession(observed,[space],probes(ids[0]),{asOf:[pin.commit]},8)
      assert.deepEqual(result.answers.map(a=>evidence(a.rows)),expected(auditHistory(vector,history),ids[0]))
      for (const answer of result.answers) assert.deepEqual(answer.pins,[pin])
      meter(result)
      cuts.push(result.stats.reads)
      for (const key of ['reads','bytes','logicalReads','logicalBytes','answerBytes'] as const) totals[key]+=result.stats[key]
      totals.peak=Math.max(totals.peak,result.stats.peak)
    }
    assert.equal(totals.reads,gets)
    assert.equal(totals.bytes,bytes)
    assert.equal(totals.logicalReads,stripes===16?499:94)
    assert(totals.peak<=8)
    assert(totals.reads<totals.logicalReads)
    t.diagnostic(JSON.stringify({totals,cuts}))
    if (stripes===1) assert(10*gets<499)
  }
})
