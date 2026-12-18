// Local only. The serving measurements exclude publication and the independent
// source and archive verifier. No caller-supplied URL, credentials or storage.
import assert from 'node:assert/strict'
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as pause} from 'node:timers/promises'
import {sha256,type Head,type Receipt,type Version} from 'digital-objects/durable-contract'
import {connect,type Input} from '../src/client.ts'
import {identity,writer,type Space} from '../src/definition.ts'
import {local,bundleWorker} from '../src/local.ts'
import type {Answer,Pin,Query} from '../src/projection/model.ts'
import {openFileAudit} from '../test/oracle/archive.ts'
import {auditHistory,scopeKey,type Model} from '../test/oracle/history.ts'
import {verifyShadow} from '../test/oracle/shadow.ts'

type Client=ReturnType<typeof connect>
type Cut={pins:Map<string,Pin>,model:Model}
const target='https://schema.org.ai/Dataset'
const probes:Query[]=[
  {kind:'incoming',verb:'uses',target,match:'exact'},
  {kind:'point',type:'Entry',id:'anchor'},
  {kind:'where',where:{tier:1}},
  {kind:'where',where:{tier:'1'}},
  {kind:'outgoing',id:'anchor',verb:'uses'},
  {kind:'incoming',target,match:'base'},
  {kind:'incoming',target:'schema.org.ai',match:'domain'},
  {kind:'point',type:'Entry',id:'retired',includeDeleted:true},
]

function fixture(n:2|8) {
  const visible:Space[]=[]
  const empty=new Set<string>()
  for (let i=0;i<n;i++) {
    for (const tenant of ['north','south']) {
      const s:Space={tenant,env:'local',ns:'gallery.invalid/room-'+i,branch:'main',variant:'control',
        owners:i===0?['a','b']:['a'],order:i===0?'vector':'strict'}
      visible.push(s)
      if ((i+1)%Math.min(n,4)===0) empty.add(scopeKey(s))
    }
  }
  // Same names, IDs, typed values and target as the authorized records.
  const hidden=[{...visible[0],tenant:'locked'},{...visible[0],variant:'hidden'}]
  const spaces=[...visible,...hidden]
  const readers=[visible,visible.slice(0,n).reverse()].map(grant=>({grant,token:crypto.randomUUID()}))
  return {spaces,readers,empty,hidden,visible}
}

function changes(phase:number,space:Space) {
  const south=space.tenant==='south'
  const data=(tier:string|number)=>JSON.stringify({tier,room:space.ns,source:space.tenant+'-'+space.variant})
  const edge=(ref:string,deleted:0|1=0)=>({verb:'uses',ref,deleted})
  function edit(id:string,body:Partial<Input>):Input {
    const act=phase+'-'+id
    return {type:'Entry',id,event:'change',step:0,act,key:act,...body}
  }
  if (phase===0) return [
    edit('anchor',{data:data(south?'1':1),rels:[edge(target)]}),
    edit('retired',{data:data('1'),rels:[edge(target)]}),
    edit('steady',{data:data(1),rels:[edge(target),edge(target+'s')]}),
  ]
  if (phase===1) return [
    edit('anchor',{data:data(south?1:'1'),rels:[edge(target+'/child'),...(south?[]:[edge(target,1)])]}),
    edit('retired',{deleted:1}),
  ]
  return [edit('anchor',{data:data(south?'1':1),rels:[edge(target,south?1:0),edge(target+'/child',1)]})]
}

// Build each cut from the owner roster and SQLite history. Sync pins are
// comparison targets only. They never supply the expected source positions.
async function publish(admin:Client,layout:ReturnType<typeof fixture>,dir:string,phase:number,
  receipts:Map<string,Receipt>) {
  const pins=new Map<string,Pin>(),heads:Head[]=[],journal:Version[]=[]
  for (const space of layout.spaces) {
    const key=scopeKey(space)
    if (!layout.empty.has(key)) {
      for (const command of changes(phase,space)) {
        assert(receipts.size<100)
        const owner=admin.owner(space,writer(space,command.type,command.id))
        const receipt=await owner.mutate(command,1)
        assert.equal(receipt.act,command.act)
        assert(!receipts.has(receipt.digest))
        receipts.set(receipt.digest,receipt)
      }
    }
    const pin=await admin.sync(space,{reverse:phase!==1,compact:phase===2,repair:false})
    pins.set(key,pin)
    for (const name of space.owners) {
      const owner=admin.owner(space,name)
      const status=await owner.status()
      assert.equal(status.pending,0)
      assert.equal(scopeKey(status.committed),key)
      assert.equal(status.committed.owner,name)
      for (const h of [status.delivered,status.audited,status.published]) assert.deepEqual(h,status.committed)
      assert.equal(status.receipts,Number(status.committed.seq))
      heads.push(status.committed)
      for (const row of await owner.history('0',10)) {
        const r=receipts.get(row.digest)
        assert(r && r.seq===row.seq && r.obj===row.obj && r.act===row.act && r.step===row.step)
        journal.push(row)
      }
    }
    await pause(15)
  }
  assert.equal(journal.length,receipts.size)
  const model=auditHistory(heads,journal)
  const archive=openFileAudit(model,'local')
  const path=join(dir,'archive')
  for (const key of await readdir(path)) {
    if (key.endsWith('.ndjson')) archive.accept(key,await readFile(join(path,key)))
  }
  const sink=archive.finish()
  assert(sink.complete && sink.unique===journal.length)
  return {pins,model,archive:{files:sink.files.length,unique:sink.unique,duplicates:sink.duplicates}}
}

function io(answers:Answer[]) {
  return answers.reduce((t,{stats})=>({reads:t.reads+stats.reads,bytes:t.bytes+stats.bytes,
    metadataBytes:t.metadataBytes+stats.metadataBytes}),{reads:0,bytes:0,metadataBytes:0})
}

async function compare(reader:Client,grant:Space[],cut:Cut,stage:string) {
  const scopes=grant.map(identity)
  const pins=scopes.map(scope=>cut.pins.get(scopeKey(scope))!)
  const allowed=new Set(scopes.map(scopeKey))
  const options={asOf:pins.map(p=>p.commit),atLeast:cut.model.heads.filter(h=>allowed.has(scopeKey(h)))}
  const queries:Query[]=[],answers:Answer[]=[]
  const proof=await verifyShadow(cut.model,scopes,async query=>{
    await pause(10)
    const answer=await reader.query(scopes,query,options)
    assert.deepEqual(answer.pins,pins)
    queries.push(query)
    answers.push(answer)
    return answer
  },probes)
  assert.deepEqual(proof.commits,options.asOf)
  // Keep the six mandatory oracle scans out of the targeted workload.
  const split=queries.length-probes.length
  assert.equal(split,6)
  assert.deepEqual(queries.slice(split),probes)
  const replay:Answer[]=[]
  async function grouped(start:number,end:number) {
    await pause(25)
    const separate=io(answers.slice(start,end))
    const result=await reader.querySession(scopes,queries.slice(start,end),options)
    assert.equal(result.answers.length,end-start)
    const session=io(result.answers)
    for (const k of ['reads','bytes','metadataBytes'] as const) assert.equal(result.stats[k],session[k])
    assert.equal(result.stats.logicalReads,separate.reads)
    assert.equal(result.stats.logicalBytes,separate.bytes)
    assert.equal(result.stats.hits,separate.reads-session.reads)
    for (const [i,answer] of result.answers.entries()) {
      assert.deepEqual(answer.pins,pins)
      assert.deepEqual(answer.rows,answers[start+i].rows)
      replay.push(answer)
    }
    return {separate,session}
  }
  const scans=await grouped(0,split)
  const targeted=await grouped(split,queries.length)
  let next=0
  const second=await verifyShadow(cut.model,scopes,async query=>{
    assert.deepEqual(query,queries[next])
    return replay[next++]
  },probes)
  assert.deepEqual(second,proof)
  assert.equal(next,queries.length)
  const hot=answers[split]
  return {stage,scopes:grant.length,heads:proof.owners,queries:proof.queries,
    documents:proof.documents,deleted:proof.deletedDocuments,removed:proof.deletedEdges,
    hot:hot.rows.length,pending:hot.stats.pendingFiles,indexed:hot.stats.indexedScopes,
    targeted,scans,rows:answers.slice(split).map(a=>a.rows.length)}
}

async function restrictions(reader:Client,grant:Space[],forbidden:Space[],first:Cut,last:Cut) {
  const scopes=grant.map(identity)
  const asOf=scopes.map(s=>first.pins.get(scopeKey(s))!.commit)
  let rejected=0
  for (const other of forbidden) {
    const hidden=first.pins.get(scopeKey(other))!
    const mixed=[...scopes,identity(other)]
    const cut={asOf:[...asOf,hidden.commit]}
    await assert.rejects(reader.query(mixed,probes[0],cut),/forbidden/)
    await assert.rejects(reader.querySession(mixed,probes,cut),/forbidden/)
    // Even an actual archived commit from another tenant cannot replace an allowed one.
    const swapped={asOf:[hidden.commit,...asOf.slice(1)]}
    await assert.rejects(reader.querySession(scopes,probes,swapped),/invalid manifest or scope/)
    rejected+=3
  }
  const tail=last.model.heads.find(h=>grant.some(s=>scopeKey(h)===scopeKey(s)) &&
    first.model.heads.some(b=>b.obj===h.obj && b.seq!==h.seq))!
  assert(tail)
  await assert.rejects(reader.querySession(scopes,probes,{asOf,atLeast:[tail]}),/not covered/)
  return rejected+1
}

export async function runSparse(n:2|8=8) {
  assert(n===2 || n===8,'fixed local admission sizes only')
  const layout=fixture(n)
  const {spaces,readers,hidden,visible,empty}=layout
  const operator=crypto.randomUUID()
  const definition={spaces,parallelReads:4 as const,expires:Date.now()+240000,
    principals:[{actor:'admin',session:'local',hash:sha256(operator),scopes:spaces,write:true,operate:true},
      ...readers.map(({token,grant},i)=>({actor:'viewer-'+i,session:'local',hash:sha256(token),
        scopes:grant,write:false,operate:false}))]}
  const bundle=await bundleWorker()
  const dir=await mkdtemp(join(tmpdir(),'sparse-'))
  const open=()=>local(dir,definition,0,false,bundle)
  const receipts=new Map<string,Receipt>()
  const observations:Awaited<ReturnType<typeof compare>>[]=[]
  let dev:Awaited<ReturnType<typeof open>>|undefined
  let rejected=0
  try {
    dev=await open()
    const admin=connect(dev.url,operator)
    const first=await publish(admin,layout,dir,0,receipts)
    const lag=await publish(admin,layout,dir,1,receipts)
    for (const {token,grant} of readers) {
      const sample=await compare(connect(dev.url,token),grant,lag,'lag')
      assert(sample.pending>0 && sample.indexed>0 && sample.deleted>0 && sample.removed>0)
      observations.push(sample)
    }
    const latest=await publish(admin,layout,dir,2,receipts)
    assert.equal(receipts.size,(spaces.length-empty.size)*6)
    await dev.close()
    dev=undefined
    dev=await open()
    for (const {token,grant} of readers) {
      const reader=connect(dev.url,token)
      const current=await compare(reader,grant,latest,'compact')
      assert.equal(current.pending,0)
      observations.push(current)
      const original=await compare(reader,grant,first,'original')
      assert.equal(original.deleted,0)
      const old=await compare(reader,grant,lag,'old-lag')
      const before=observations.find(s=>s.stage==='lag' && s.scopes===grant.length)!
      assert.deepEqual(old.rows,before.rows)
      observations.push(original,old)
      const extra=visible.find(s=>!grant.includes(s))
      rejected+=await restrictions(reader,grant,extra?[...hidden,extra]:hidden,first,latest)
    }
    return {node:process.version,bundle:sha256(bundle),spaces:spaces.length,owners:latest.model.heads.length,
      empty:empty.size,hidden:hidden.length,mutations:receipts.size,rejected,archive:latest.archive,observations}
  } finally {
    await dev?.close()
    await rm(dir,{force:true,recursive:true})
  }
}

if (import.meta.main) {
  assert.deepEqual(process.argv.slice(2),['--run'])
  console.log(JSON.stringify(await runSparse(),null,2))
}
