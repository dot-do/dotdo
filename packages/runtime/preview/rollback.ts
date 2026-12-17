import assert from 'node:assert/strict'
import type {Receipt} from 'digital-objects/durable-contract'
import type {connect} from '../src/client.ts'
import {identity,writer,type Space} from '../src/definition.ts'
import type {Answer,Pin,Query} from '../src/projection/model.ts'
import type {Model} from '../test/oracle/history.ts'
import {verifyShadow} from '../test/oracle/shadow.ts'

type Client=ReturnType<typeof connect>
type Rehearsal={
  operator:Client, reader:Client,
  live:Space, sample:Space, hidden:Space,
  old:Pin, prior:Model, tail:Receipt, target:string, second:string,
  waitForPoint:(deletion:Receipt)=>Promise<Answer>,
  auditedCurrent:(deletion:Receipt,pin:Pin)=>Promise<Model>,
  record:(stage:string,details:unknown)=>Promise<void>
}

// The initial and current models come from independent owner and sink checks.
// Never infer either roster, missing rows or tombstones from the index.
export async function rehearseRollback(plan:Rehearsal) {
  const {operator,reader,live,sample,hidden,old,prior,tail,target,second,record}=plan
  const allowed=[identity(live)]
  const incoming:Query={kind:'incoming',target}
  const probes:Query[]=[incoming,{kind:'point',type:'Post',id:second,includeDeleted:true}]
  const clear={incoming:null,outgoing:null,point:null,where:null}
  const pinned={...clear,incoming:old.commit}
  const flags=async(expected:typeof pinned|typeof clear)=>{
    assert.deepEqual(await operator.readPins(live),expected)
    assert.deepEqual(await operator.readPins(sample),clear)
  }
  await flags(clear)
  await assert.rejects(reader.readPins(live),/forbidden/)
  await assert.rejects(reader.setReadPin(live,'incoming',old.commit,null),/forbidden/)
  await assert.rejects(reader.querySession([live,hidden],[incoming],{asOf:[old.commit,old.commit]}),/forbidden/)

  const before=await verifyShadow(prior,allowed,
    q=>reader.query([live],q,{asOf:[old.commit]}),probes)
  assert.deepEqual(before.commits,[old.commit])
  await record('previous cut checked before rollback',before)
  await operator.setReadPin(live,'incoming',old.commit,null)
  await assert.rejects(operator.setReadPin(live,'incoming',null,null),/flag_conflict/)
  await flags(pinned)
  const rolled=await reader.query([live],incoming)
  assert.deepEqual(rolled.pins,[old])
  assert.equal(rolled.rows.length,2)
  await assert.rejects(reader.query([live],incoming,{atLeast:[tail]}),/required source position not covered/)

  const owner=writer(live,'Post',second)
  const deletion=await operator.owner(live,owner).mutate({type:'Post',id:second,event:'delete',
    act:'delete',key:'delete',step:0,deleted:1})
  const point=await plan.waitForPoint(deletion)
  const current=point.pins[0].commit
  assert.notEqual(current,old.commit)
  assert.equal(point.rows.length,1)
  assert.equal(point.rows[0].deleted,1)
  assert.equal(point.rows[0].digest,deletion.digest)
  const authoritative=await reader.owner(live,owner).get('Post',second)
  assert.equal(authoritative?.deleted,1)
  assert.equal(authoritative.digest,deletion.digest)
  await assert.rejects(reader.query([live],incoming,{atLeast:[deletion]}),/required source position not covered/)

  // Incoming defaults must still select the previous commit after the write.
  // Other kinds use explicit history only for this old-view comparison.
  const active=await verifyShadow(prior,allowed,
    q=>reader.query([live],q,q.kind==='incoming'?{}:{asOf:[old.commit]}),probes)
  assert.deepEqual(active,before)
  const truth=await plan.auditedCurrent(deletion,point.pins[0])
  const atLeast=[tail,deletion]
  const candidate=await verifyShadow(truth,allowed,
    q=>reader.query([live],q,{asOf:[current],atLeast}),probes)
  assert.deepEqual(candidate.commits,[current])
  await flags(pinned)
  await record('replacement cut checked with rollback active',{active,candidate,
    tailDigest:tail.digest,deletionDigest:deletion.digest})

  await operator.setReadPin(live,'incoming',null,old.commit)
  await flags(clear)
  const restored=await verifyShadow(truth,allowed,q=>reader.query([live],q,{atLeast}),probes)
  assert.deepEqual(restored,candidate)
  assert.equal((await reader.query([live],incoming,{atLeast:[deletion]})).rows.length,0)
  const result={schema:1,before,active,candidate,restored}
  await record('rollback, continuing writes and restoration verified',result)
  return result
}
