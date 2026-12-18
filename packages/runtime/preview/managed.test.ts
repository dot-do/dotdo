import assert from 'node:assert/strict'
import {test} from 'node:test'
import {identity} from '../src/definition.ts'
import {posters} from '../test/start.ts'
import {confirmManaged} from './managed.ts'

test('a visible journal tip alone cannot prove independent replay',async()=>{
  const h={...identity(posters),owner:'posters',epoch:1,gen:1,obj:'a'.repeat(64),seq:'1',digest:'b'.repeat(64)}
  const truth={heads:[h]}
  const missing={files:[],missing:[{head:h,from:'1',to:'1'}],complete:false,duplicates:0,unique:0}
  const proof={...missing,files:[{key:'new',bytes:22,decodedBytes:20,rows:1,sha256:'d'.repeat(64)}],
    missing:[],complete:true,unique:1}
  let syncs=0,checks=0
  const status={committed:h,published:h,delivered:h,audited:h,pending:0,receipts:1}
  const client={
    async sync(_s:unknown,opts:unknown){
      assert.deepEqual(opts,{repair:false})
      syncs++
      return {scope:identity(posters),heads:[h],commit:'c'.repeat(64)}
    },
    owner:()=>({status:async()=>status})
  } as unknown as Parameters<typeof confirmManaged>[3]
  const pause=async()=>{}
  const check=(read:Parameters<typeof confirmManaged>[2],absent='old')=>confirmManaged(truth,posters,read,client,absent,pause)
  await assert.rejects(check(async()=>missing),/managed sink deadline/)
  await assert.rejects(check(async()=>proof,'new'),/original roll reappeared/)
  await assert.rejects(check(async()=>{throw Error('bad bytes')}),/bad bytes/)
  await assert.rejects(check(async()=>({...proof,unique:0})),/missing sink proof/)
  assert.equal(syncs,0)
  await assert.rejects(check(async()=>({...missing,missing:[{head:h,from:'0',to:'1'}]})),/unexpected missing position/)
  const result=await check(async()=>++checks<3?missing:proof)
  assert.equal(result.polls,3)
  assert.equal(syncs,1)
  status.pending=1
  await assert.rejects(check(async()=>proof),/owner backlog/)
  status.pending=0
  status.audited={...h,seq:'0'}
  await assert.rejects(check(async()=>proof),/unconfirmed managed owner/)
})
