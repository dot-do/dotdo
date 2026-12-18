// Local screen only. Build synthetic, digest-checked projection cuts in isolated
// Miniflare buckets. The unchanged Worker authorizes and serves every read.
import assert from 'node:assert/strict'
import {Miniflare} from 'miniflare'
import {sha256,type Head,type Version} from 'digital-objects/durable-contract'
import {connect} from '../src/client.ts'
import {identity,validateDefinition,writer,type Space} from '../src/definition.ts'
import {bundleWorker} from '../src/local.ts'
import {latest,root} from '../src/projection/audit.ts'
import {Projection,type Bucket} from '../src/projection/index.ts'
import {shard,type Edge,type Manifest,type Part,type Pin,type ProjectionIO,type Reverse} from '../src/projection/model.ts'
import {fold,indexReverse,PublicationFiles,reverseTail} from '../src/projection/parts.ts'
import {urlTarget} from '../src/projection/targets.ts'
import {auditHistory} from '../test/oracle/history.ts'
import {dataset,next,repo,scope,source} from '../test/projection/fixtures.ts'
import {command,evidence,expected,keys,probes} from './driver.ts'

type Layout='host'|'striped'|'shared'
type Load='hot'|'wide'|'sparse'
type Client=ReturnType<typeof connect>
const layouts:Layout[]=['host','striped','shared']
const width=4
const host=(ref:string)=>urlTarget(ref)?.host??ref

// Both prototypes keep the native reverse schema and coverage check. Only build
// at a clean base or forced source compaction. Lag reads use the ordinary tail.
async function buildReverse(files:PublicationFiles,pin:Manifest,layout:Layout) {
  if (layout==='host') return indexReverse(files,pin,4,false)
  const {scope,rels}=pin
  const buckets=layout==='shared'?1:4
  const {etag,index,pending}=await reverseTail(files,pin)
  if (index?.buckets===buckets && !pending.length) return
  const parts:Part[]=[]
  if (layout==='shared') {
    // Every authorized request reads a complete source vector. Reuse immutable
    // outgoing fragments in their original order. The single bucket deliberately
    // trades host routing for zero new Parquet writes and session range reuse.
    for (const part of rels) parts.push({...part,shard:0})
  } else {
    const winners=await fold<Edge>(files,scope,rels)
    const groups=new Map<number,Edge[]>()
    for (const row of winners.values()) {
      const bucket=shard(host(row.ref),buckets)
      const lane=host(row.ref)===host(dataset)?shard(row.id,width):0
      const key=bucket*width+lane
      if (!groups.has(key)) groups.set(key,[])
      groups.get(key)!.push(row)
    }
    // The native lookup fans out to all files with the same host shard.
    const jobs=[...groups]
    for (let i=0;i<jobs.length;i+=width) {
      parts.push(...await Promise.all(jobs.slice(i,i+width).map(([key,rows])=>{
        rows.sort((a,b)=>a.ref<b.ref?-1:a.ref>b.ref?1:a.id<b.id?-1:a.id>b.id?1:0)
        return files.put('reverse',Math.floor(key/width),rows)
      })))
    }
  }
  const payload={schema:1 as const,scope,buckets,coverage:rels.map(p=>p.name),parts}
  const reverse:Reverse={...payload,digest:sha256(JSON.stringify(payload))}
  await files.cas('reverse/heads/'+root(scope)+'.json',reverse,etag)
}

function workload(load:Load,n:number) {
  const dense=load!=='sparse'
  return Array.from({length:dense?1:8},(_,i)=>{
    const owners=Array.from({length:load==='hot'?n:dense?4:1},(_,j)=>'owner-'+j)
    const space:Space={...scope,tenant:'tenant-'+Math.floor(i/4),ns:'hot.invalid/'+(i%4),
      owners,order:dense?'vector':'strict'}
    const ids=keys(space,load==='wide'?1024:dense?2*n:4)
    const heads=new Map<string,Head>(owners.map(o=>[o,source(o,identity(space))]))
    const history:Version[]=[]
    function advance(phase:number) {
      const delta:Version[]=[]
      if (!dense && i%4===3) return delta
      for (const [j,id] of ids.entries()) {
        if ((phase===1 && j%4>=2) || (phase===2 && j%4!==0)) continue
        const {type,content,data}=command(j,ids)
        const deleted=phase===1 && j%4===1?1:0
        const event=deleted?'delete':phase===0?'create':'update'
        const target=dense || (i%4===0 && j===0)?dataset:'https://github.com/example/other'
        const rels=(phase===0 || deleted?[target,repo]:[target]).map(ref=>({
          verb:'about',ref,deleted:phase===1?1 as const:0 as const,
        }))
        const owner=writer(space,type,id)
        const row=next(heads.get(owner)!,{id,type,rels,event,deleted,
          content:deleted?'':content,data:deleted?'':data})
        heads.set(owner,row)
        delta.push(row)
      }
      history.push(...delta)
      return delta
    }
    return {space,heads,history,advance,id:ids[0]}
  })
}

const io=():ProjectionIO=>({reads:0,bytes:0,putAttempts:0,putBytes:0})
function add(dest:ProjectionIO,src:ProjectionIO) {
  for (const k of Object.keys(dest) as (keyof ProjectionIO)[]) dest[k]+=src[k]
}
type Cut={pins:Pin[],hashes:string[],heads:Head[],id:string}
async function observe(client:Client,spaces:Space[],cut:Cut,stage:string) {
  const {pins,hashes,heads,id}=cut
  const queries=probes(id)
  const options={asOf:pins.map(p=>p.commit),atLeast:heads}
  const single=await client.query(spaces,queries[3],options)
  assert.deepEqual(single.pins,pins)
  assert.equal(evidence(single.rows),hashes[3])
  const group=await client.querySession(spaces,queries,options)
  assert.deepEqual(group.answers.map(a=>evidence(a.rows)),hashes)
  for (const answer of group.answers) assert.deepEqual(answer.pins,pins)
  assert.deepEqual(group.answers[3].rows,single.rows)
  assert.equal(group.stats.reads,group.answers.reduce((n,a)=>n+a.stats.reads,0))
  assert.equal(group.stats.bytes,group.answers.reduce((n,a)=>n+a.stats.bytes,0))
  const charge=({reads,bytes}:{reads:number,bytes:number})=>({reads,bytes})
  return {stage,links:single.rows.length,pending:single.stats.pendingFiles,indexed:single.stats.indexedScopes,
    single:charge(single.stats),group:charge(group.stats),answerBytes:group.stats.answerBytes}
}

async function screen(script:string,layout:Layout,load:Load,n:number) {
  const namespaces=workload(load,n)
  const spaces=namespaces.map(ns=>ns.space)
  const hidden:Space={...spaces[0],tenant:'not-granted'}
  const token=crypto.randomUUID()
  const definition=validateDefinition({spaces:[...spaces,hidden],parallelReads:width,expires:Date.now()+90000,
    principals:[{actor:'reader',session:'screen',hash:sha256(token),scopes:spaces,write:false,operate:false}]})
  const mf=new Miniflare({script,modules:true,host:'127.0.0.1',port:0,cf:false,compatibilityDate:'2026-07-14',
    compatibilityFlags:['nodejs_compat'],bindings:{DEFINITION:definition},r2Buckets:['INDEX'],
    durableObjects:{OWNERS:{className:'Owner',useSQLite:true},REGISTRY:{className:'Registry',useSQLite:true}}})
  try {
    const client=connect(String(await mf.ready),token)
    const bucket:Bucket=await mf.getR2Bucket('INDEX')
    const common=io(),reverse=io()
    const app=new Projection(bucket,{buckets:1,parallelReads:width,onProjection:m=>add(common,m.coordinator)})
    const hiddenRow=next(source(hidden.owners[0],identity(hidden)),{rels:[{verb:'about',ref:dataset,deleted:0}]})
    const hiddenPin=await new Projection(bucket).publish(hidden,[hiddenRow],[hiddenRow])
    await new Projection(bucket).publish(hidden,[hiddenRow],[],{compact:true})
    const cuts:Cut[]=[]
    const samples:Awaited<ReturnType<typeof observe>>[]=[]
    const stages=['base','lag','compact']
    for (let phase=0;phase<stages.length;phase++) {
      const pins:Pin[]=[]
      for (const ns of namespaces) {
        const delta=ns.advance(phase)
        const pin=await app.publish(ns.space,[...ns.heads.values()],delta,{compact:phase===2,reverse:false})
        pins.push(pin)
        if (phase===1) continue
        // Common harness read: in production publish already has the manifest.
        const manifest=(await latest(new PublicationFiles(bucket),ns.space))!.value
        assert.equal(manifest.commit,pin.commit)
        const files=new PublicationFiles(bucket,undefined,width)
        await buildReverse(files,manifest,layout)
        add(reverse,files.io())
      }
      const heads=namespaces.flatMap(ns=>[...ns.heads.values()])
      const model=auditHistory(heads,namespaces.flatMap(ns=>ns.history))
      const id=namespaces[0].id
      const cut={pins,heads:model.heads,id,hashes:expected(model,id)}
      cuts.push(cut)
      const sample=await observe(client,spaces,cut,stages[phase])
      assert.equal(sample.indexed,spaces.length)
      assert.equal(sample.pending>0,phase===1)
      samples.push(sample)
    }
    samples.push(await observe(client,spaces,cuts[1],'historical'))
    assert(samples.at(-1)!.pending>0)
    const asOf=cuts[0].pins.map(p=>p.commit)
    const queries=probes(cuts[0].id)
    await assert.rejects(client.querySession([...spaces,hidden],queries,{asOf:[...asOf,hiddenPin.commit]}),/forbidden/)
    await assert.rejects(client.querySession(spaces,queries,{asOf:[hiddenPin.commit,...asOf.slice(1)]}),/invalid manifest or scope/)
    await assert.rejects(client.querySession(spaces,queries,{asOf,atLeast:cuts[2].heads}),/not covered/)
    return {layout,load,common,reverse,samples,commits:sha256(JSON.stringify(cuts.map(c=>c.pins)))}
  } finally { await mf.dispose() }
}

export async function hotScreen(owners:4|100=100) {
  assert(owners===4 || owners===100)
  const script=await bundleWorker()
  const results:Awaited<ReturnType<typeof screen>>[]=[]
  const loads:Load[]=owners===100?['hot','sparse','wide']:['hot','sparse']
  for (const load of loads) {
    for (const layout of layouts) {
      const result=await screen(script,layout,load,owners)
      const control=results.find(r=>r.load===load)
      if (control) {
        assert.equal(result.commits,control.commits)
        assert.deepEqual(result.common,control.common)
        assert.deepEqual(result.samples.map(s=>[s.links,s.pending,s.indexed]),
          control.samples.map(s=>[s.links,s.pending,s.indexed]))
      }
      results.push(result)
    }
  }
  return {worker:sha256(script),owners,results}
}

if (import.meta.main) {
  assert.deepEqual(process.argv.slice(2),['--run'])
  console.log(JSON.stringify(await hotScreen()))
}
