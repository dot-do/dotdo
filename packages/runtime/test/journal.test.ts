import assert from 'node:assert/strict'
import {test} from 'node:test'
import {mkdtemp,rm,readdir,rename} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {sha256} from 'digital-objects/durable-contract'
import {connect} from '../src/client.ts'
import {validateDefinition} from '../src/definition.ts'
import {local} from '../src/local.ts'
import {posters as scope} from './start.ts'

for (const intake of ['scan','checkpoint'] as const) test(intake+' journal projection can restart, page, compact, and serve exact cuts while managed audit is outstanding',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dotdo-journal-'))
  const token=crypto.randomUUID()
  const config=validateDefinition({expires:Date.now()+120000,spaces:[scope],transport:'journal',intake,projectors:1,
    shards:1,parallelReads:4,batch:true,overlap:true,
    principals:[{actor:'writer',session:'journal',hash:sha256(token),scopes:[scope],operate:true,write:true}]})
  assert.throws(()=>validateDefinition({...config,projectors:4}),/invalid_shards/)
  let dev=await local(dir,config,0,true)
  t.after(async()=>{await dev.close();await rm(dir,{recursive:true,force:true})})
  let client=connect(dev.url,token)
  const owner=()=>client.owner(scope,scope.owners[0])
  const target='https://schema.org.ai/Dataset'
  const input=(i:number)=>({type:'Post',id:String(i),key:'post'+i,act:'post'+i,event:'create',step:0,
    rels:[{verb:'about',ref:target,deleted:0 as const}],data:JSON.stringify({revision:i})})
  const empty=await client.sync(scope)
  for (let i=0;i<2;i++) await owner().mutateBatch(Array.from({length:64},(_,j)=>input(i*64+j)),1)
  const tail=await owner().mutate(input(128))
  await assert.rejects(client.advance(scope,{failBeforeHead:true}),/injected/)
  const query={kind:'incoming' as const,target}
  assert.deepEqual((await client.query([scope],query)).pins,[empty])
  const {pin}=await client.advance(scope,{reverse:false})
  assert.equal(pin.heads[0].seq,'128')
  await assert.rejects(client.query([scope],query,{atLeast:[tail]}),/unavailable/)
  assert.equal((await client.query([scope],query)).rows.length,128)
  await dev.close()
  dev=await local(dir,config,0,true)
  client=connect(dev.url,token)
  const resumed=await client.advance(scope,{compact:true})
  assert.equal(resumed.pin.heads[0].digest,tail.digest)
  assert.deepEqual(await owner().mutate(input(128)),tail)
  const status=await owner().status()
  assert.equal(status.published.seq,'129')
  assert.equal(status.pending,129)
  assert.equal(status.audited.seq,'0')
  const {answers}=await client.querySession([scope],[query,{kind:'outgoing'},{kind:'where',where:{}}],
    {asOf:[resumed.pin.commit],atLeast:[tail]})
  assert.deepEqual(answers.map(a=>a.rows.length),[129,129,129])
  assert.equal((await client.query([scope],query,{asOf:[pin.commit]})).rows.length,128)
  const archive=join(dir,'archive')
  // Wait for an actual delivery without acknowledging any position.
  for (let i=0;i<60 && (await owner().status()).delivered.seq!=='129';i++)
    await new Promise(resolve=>setTimeout(resolve,100))
  assert.equal((await owner().status()).delivered.seq,'129')
  const file=join(archive,(await readdir(archive)).find(f=>f.endsWith('.ndjson'))!)
  await rename(file,join(dir,'removed'))
  await assert.rejects(client.sync(scope,{repair:false}),/missing sink/)
  const partial=await client.advance(scope,{managed:true,repair:false})
  assert.equal(partial.pin.heads[0].digest,tail.digest)
  const pending=(await owner().status()).pending
  assert(pending>0)
  // A faster journal head is not evidence of any managed bytes. Repeating
  // the same incomplete inventory must not discharge outstanding debt.
  await client.advance(scope,{managed:true,repair:false,compact:true})
  assert.equal((await owner().status()).pending,pending)
  await assert.rejects(client.sync(scope,{repair:false}),/missing sink/)
  assert.equal((await client.query([scope],query,{atLeast:[tail]})).rows.length,129)
  await rename(join(dir,'removed'),file)
  const full=await client.advance(scope,{managed:true})
  assert.equal(full.pin.heads[0].digest,tail.digest)
  assert.equal((await owner().status()).pending,0)
  await client.sync(scope,{repair:false,compact:true})
  const drained=await owner().status()
  assert.equal(drained.pending,0)
  assert.deepEqual(drained.committed,drained.audited)
  assert.deepEqual(drained.published,drained.audited)
  await rename(file,join(dir,'absent'))
  await assert.rejects(client.sync(scope,{repair:false}),/missing sink/)
  await rename(join(dir,'absent'),file)
  await client.sync(scope,{repair:false})
})
