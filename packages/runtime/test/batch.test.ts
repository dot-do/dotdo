import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {sha256} from 'digital-objects/durable-contract'
import {connect,type Input} from '../src/client.ts'
import {writer,type Space} from '../src/definition.ts'
import {posters} from './start.ts'
import {local} from '../src/local.ts'

test('one-owner batch preserves atomicity, authority, per-step receipts and pinned graph answers',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dotdo-batch-'))
  const space:Space={...posters,owners:['east','west'],order:'vector'}
  const token=crypto.randomUUID(),reader=crypto.randomUUID()
  const definition={expires:Date.now()+120000,spaces:[space],batch:true,principals:[
    {actor:'clerk',session:'1',scopes:[space],hash:sha256(token),write:true,operate:true},
    {actor:'read',session:'2',scopes:[space],hash:sha256(reader),write:false,operate:false}]}
  let dev=await local(dir,definition,0,true)
  t.after(async()=>{await dev.close();await rm(dir,{recursive:true,force:true})})
  const id='a'
  const key=writer(space,'Post',id)
  const client=()=>connect(dev.url,token)
  const owner=()=>client().owner(space,key)
  const target='https://schema.org.ai/Dataset'
  const cmd=(i:number):Input=>({type:'Post',id,key:'job-'+i,step:i,act:'write-'+i,event:'edit',
    data:JSON.stringify({revision:i}),rels:i===0?[{verb:'about',ref:target,deleted:0}]:[]})
  const inputs=Array.from({length:64},(_,i)=>cmd(i))
  let wrong='b'
  while(writer(space,'Post',wrong)===key) wrong+='b'
  await assert.rejects(connect(dev.url,reader).owner(space,key).mutateBatch(inputs,1),/forbidden/)
  await assert.rejects(owner().mutateBatch([...inputs,cmd(64)],1),/invalid_batch/)
  await assert.rejects(owner().mutateBatch(inputs,2),/stale_generation/)
  await assert.rejects(owner().mutateBatch([cmd(0),{...cmd(1),id:wrong}],1),/wrong_owner/)
  await assert.rejects(owner().mutateBatch([cmd(0),{...cmd(1),event:'test-abort'}],1),/injected_rollback/)
  assert.equal((await owner().status()).receipts,0)
  assert.deepEqual(await owner().links('Post',id),[])
  const first=await owner().mutateBatch(inputs,1)
  assert.equal(new Set(first.map(r=>r.digest)).size,64)
  await dev.close()
  dev=await local(dir,definition,0,true)
  assert.deepEqual(await owner().mutateBatch(inputs,1),first)
  assert.deepEqual(await owner().mutate(inputs[0]),first[0])
  await assert.rejects(owner().mutateBatch([cmd(64),{...cmd(0),data:'{}'}],1),/idempotency_conflict/)
  const pin=await client().sync(space)
  const history=await owner().history()
  assert.equal(history.length,64)
  assert.deepEqual(history.map(row=>row.digest),first.map(r=>r.digest))
  assert.equal((await owner().status()).pending,0)
  assert.equal((await client().query([space],{kind:'incoming',target},{asOf:[pin.commit]})).rows.length,1)
  assert.equal((await client().query([space],{kind:'where',where:{revision:63}},{atLeast:first})).rows.length,1)
})
