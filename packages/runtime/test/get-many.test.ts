import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {sha256} from 'digital-objects/durable-contract'
import {connect} from '../src/client.ts'
import {writer,type Space} from '../src/definition.ts'
import {local} from '../src/local.ts'
import {posters} from './start.ts'

test('one reader can fetch ordered current versions under one head and a writer can fence that head',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dotdo-read-batch-'))
  const space:Space={...posters,owners:['east','west'],order:'vector'}
  const hidden={...space,tenant:'hidden'}
  const write=crypto.randomUUID(),read=crypto.randomUUID()
  const definition={expires:Date.now()+120000,spaces:[space,hidden],batch:true,principals:[
    {actor:'clerk',session:'1',scopes:[space],hash:sha256(write),write:true,operate:false},
    {actor:'reader',session:'2',scopes:[space],hash:sha256(read),write:false,operate:false}]}
  let dev=await local(dir,definition)
  t.after(async()=>{await dev.close();await rm(dir,{recursive:true,force:true})})
  const owner=space.owners[0]
  const same=[]
  let other
  for (let i=0;same.length<3 || !other;i++) {
    const key={type:'Post',id:String(i)}
    if (writer(space,key.type,key.id)===owner) same.push(key)
    else other=key
  }
  const [a,b,c]=same
  const reader=()=>connect(dev.url,read).owner(space,owner)
  const clerk=connect(dev.url,write).owner(space,owner)
  const cmd={act:'new',key:'new',step:0,event:'create',data:'{}'}
  await assert.rejects(reader().mutate({...a,...cmd}),/forbidden/)
  await clerk.mutateBatch([{...a,...cmd},{...b,...cmd,step:1}],1)
  await clerk.mutate({...b,act:'delete',key:'delete',step:0,event:'delete',deleted:1})
  const keys=[b,c,a,b]
  const calls:string[]=[]
  const measured=connect(dev.url,read,async (input,init)=>{
    calls.push(new URL(String(input)).pathname)
    return fetch(input,init)
  })
  const view=await measured.owner(space,owner).getMany(keys)
  assert.deepEqual(calls,['/v1/get-many'])
  assert.deepEqual(view.committed,(await clerk.status()).committed)
  assert.deepEqual(view.rows,await Promise.all(keys.map(k=>reader().get(k.type,k.id))))
  assert.equal(view.rows[0]?.deleted,1)
  assert.equal(view.rows[1],null)
  assert.equal(view.rows[2]?.id,a.id)
  const update={...cmd,...c,step:2,expectedHead:view.committed}
  await clerk.mutate(update)
  await assert.rejects(clerk.mutate({...update,step:3}),/head_conflict/)
  assert.equal((await reader().getMany(Array(64).fill(c))).rows.length,64)
  await assert.rejects(reader().getMany([]),/invalid_batch/)
  await assert.rejects(reader().getMany(Array(65).fill(c)),/invalid_batch/)
  await assert.rejects(reader().getMany([a,null as never]),/invalid_batch/)
  await assert.rejects(reader().getMany([a,other]),/wrong_owner/)
  await assert.rejects(connect(dev.url,read).owner(hidden,owner).getMany([a]),/forbidden/)
  await assert.rejects(connect(dev.url,'invalid').owner(space,owner).getMany([a]),/forbidden/)
  assert.equal((await clerk.status()).receipts,4)
  await dev.close()
  dev=await local(dir,{...definition,batch:false})
  await assert.rejects(reader().getMany(keys),/forbidden/)
  assert.deepEqual(await reader().get(a.type,a.id),view.rows[2])
})
