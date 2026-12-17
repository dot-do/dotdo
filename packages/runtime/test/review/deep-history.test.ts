import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {sha256,type Receipt} from 'digital-objects/durable-contract'
import {connect,type Input} from '../../src/client.ts'
import {identity} from '../../src/definition.ts'
import {local} from '../../src/local.ts'
import {exportRecovery,verifyRecovery} from '../../src/recovery.ts'
import {posters} from '../start.ts'

test('a 1,001-version owner exports all evidence and refuses early restore before fencing',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'deep-history-'))
  let close:(()=>Promise<void>)|undefined
  t.after(async()=>{try{await close?.()}finally{await rm(dir,{recursive:true,force:true})}})
  const writer=crypto.randomUUID(),operator=crypto.randomUUID()
  const scope=identity(posters),owner=posters.owners[0]
  const dev=await local(join(dir,'dev'),{spaces:[posters],intake:'checkpoint',batch:true,
    expires:Date.now()+120000,principals:[
      {actor:'author',session:'writer',hash:sha256(writer),scopes:[scope],write:true,operate:false},
      {actor:'operator',session:'test',hash:sha256(operator),scopes:[scope],write:true,operate:true}
    ]})
  close=dev.close
  let requests=0
  const send:typeof fetch=async(url,init)=>{
    assert.equal(new URL(String(url)).hostname,'127.0.0.1')
    assert(++requests<=64,'request budget')
    return fetch(url,init)
  }
  const admin=connect(dev.url,operator,send),source=connect(dev.url,writer,send).owner(scope,owner)
  const type='Entry',id='one'
  const command=(n:number):Input=>({type,id,step:0,act:'edit-'+n,key:'job-'+n,
    event:n===1?'create':'edit',expected:String(n-1),data:JSON.stringify({revision:n})})
  const first=await source.mutate(command(1))
  const prior=await admin.sync(scope,{repair:false})
  assert.equal(prior.heads[0].digest,first.digest)

  let witness:Receipt=first
  for(let n=2;n<=1001;n+=64) {
    const commands=Array.from({length:Math.min(64,1002-n)},(_,i)=>command(n+i))
    const replies=await source.mutateBatch(commands,first.gen)
    assert.deepEqual(replies.map(r=>r.seq),commands.map((_,i)=>String(n+i)))
    witness=replies.at(-1)!
    // Bound delivery repair to one small group per sync.
    if(witness.seq==='513') await admin.sync(scope)
  }
  const live=await admin.sync(scope,{compact:true})
  const expected=live.heads[0]
  const before=await source.status()
  assert.equal(expected.seq,'1001')
  assert.equal(expected.digest,witness.digest)
  assert.equal(before.receipts,1001)
  assert.equal(before.pending,0)
  for(const h of [before.committed,before.delivered,before.audited,before.published]) assert.deepEqual(h,expected)
  const point={kind:'point',type,id} as const
  const historical=await admin.query([scope],point,{asOf:[prior.commit]})
  assert.deepEqual(historical.pins,[prior])
  assert.equal(historical.rows[0].digest,first.digest)
  const current=await admin.query([scope],point)
  assert.deepEqual(current.pins,[live])
  assert.equal(current.rows[0].digest,witness.digest)

  const path=join(dir,'owner.ndjson')
  const seal=await exportRecovery(dev.url,operator,expected,path,{send})
  assert.deepEqual(seal.pin,expected)
  assert.equal(seal.pages,11)
  // Even the entire file including receipts fits under the journal byte cap.
  assert(seal.bytes<(2<<20))
  const intent={...command(1001),actor:'author'}
  assert.deepEqual(await verifyRecovery(path,seal,intent),witness)
  await assert.rejects(verifyRecovery(path,seal,{...intent,data:'{}'}),/invalid_recovery_evidence/)

  await assert.rejects(admin.restore(scope,{owner,expected,commit:prior.commit}),{message:'restore_budget'})
  const inventory=await admin.inventory(scope) as {active:boolean,retired:unknown[],restore?:unknown}[]
  assert.equal(inventory.length,1)
  assert(inventory[0].active && !inventory[0].restore && !inventory[0].retired.length)
  assert.deepEqual(await source.status(),before)
  const stillLive=await admin.query([scope],point)
  assert.deepEqual(stillLive.pins,current.pins)
  assert.deepEqual(stillLive.rows,current.rows)

  const next=command(1002)
  await assert.rejects(source.mutate({...next,expectedHead:prior.heads[0]},first.gen),/head_conflict/)
  const receipt=await source.mutate({...next,expectedHead:expected},first.gen)
  assert.equal(receipt.seq,'1002')
  assert.equal(receipt.obj,expected.obj)
  assert.equal(receipt.epoch,expected.epoch)
  assert.equal(receipt.gen,expected.gen)
  assert.deepEqual(await source.mutate(command(1),first.gen),first)
  assert.deepEqual(await source.mutate(command(1001),first.gen),witness)
  const final=await admin.sync(scope,{repair:false})
  const end=await source.status()
  assert.equal(end.receipts,1002)
  assert.equal(end.pending,0)
  assert.equal(end.committed.digest,receipt.digest)
  assert.deepEqual(final.heads,[end.committed])
  const served=await admin.query([scope],point,{atLeast:[receipt]})
  assert.deepEqual(served.pins,[final])
  assert.equal(served.rows[0].digest,receipt.digest)
  t.diagnostic(JSON.stringify({requests,exportPositions:before.receipts,pages:seal.pages,bytes:seal.bytes,
    finalPositions:end.receipts,pending:end.pending}))
})
