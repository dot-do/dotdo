import assert from 'node:assert/strict'
import {test} from 'node:test'
import {mkdtemp,rm,rename,readdir} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {sha256} from 'digital-objects/durable-contract'
import {connect} from '../src/client.ts'
import {local} from '../src/local.ts'
import {posters as scope} from './start.ts'
import {validateDefinition} from '../src/definition.ts'

test('direct projection leaves sink debt until the primary archive independently verifies every interval',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dotdo-direct-'))
  const token=crypto.randomUUID()
  const config=validateDefinition({expires:Date.now()+120000,spaces:[scope],transport:'direct',projectors:1,
    principals:[{actor:'writer',session:'direct',hash:sha256(token),scopes:[scope],operate:true,write:true}]})
  for (const transport of ['direct','sealed'] as const)
    assert.throws(()=>validateDefinition({...config,intake:'checkpoint',transport}),/invalid_checkpoint_transport/)
  let dev=await local(dir,config,0,true)
  t.after(async()=>{await dev.close();await rm(dir,{recursive:true,force:true})})
  let client=connect(dev.url,token)
  const writer=()=>client.owner(scope,scope.owners[0])
  const target='https://schema.org.ai/Dataset'
  const input={type:'Post',id:'a',key:'a',act:'a',event:'create',step:0,
    rels:[{verb:'about',ref:target,deleted:0 as const}],data:'{"revision":1}'}
  const receipt=await writer().mutate(input)
  await assert.rejects(client.advance(scope,{failBeforeHead:true}),/injected/)
  const inbox=join(dir,'archive')
  const path=join(inbox,(await readdir(inbox)).find(k=>k.endsWith('.ndjson'))!)
  const parked=join(dir,'held')
  await rename(path,parked)
  const {pin,meter}=await client.advance(scope)
  assert.equal(meter.source.accepted,1)
  const query={kind:'incoming' as const,target}
  assert.equal((await client.query([scope],query,{atLeast:[receipt]})).rows.length,1)
  await assert.rejects(client.sync(scope,{repair:false}),/missing sink/)
  const first=await writer().status()
  assert.equal(first.audited.seq,'0')
  assert.equal(first.published.seq,'1')
  assert.equal(first.pending,1)
  await dev.close()
  dev=await local(dir,config,0,true)
  client=connect(dev.url,token)
  assert.deepEqual(await writer().mutate(input),receipt)
  const tail=await writer().mutate({type:'Post',id:'a',key:'b',act:'b',event:'unlink',step:0,
    rels:[{verb:'about',ref:target,deleted:1}]})
  await client.advance(scope,{compact:true,reverse:false})
  assert.equal((await client.query([scope],query,{atLeast:[tail]})).rows.length,0)
  assert.equal((await client.query([scope],query,{asOf:[pin.commit]})).rows.length,1)
  assert.equal((await writer().status()).pending,2)
  await assert.rejects(client.sync(scope,{repair:false}),/missing sink/)
  await rename(parked,path)
  await client.sync(scope,{compact:true,repair:false})
  const drained=await writer().status()
  assert.equal(drained.pending,0)
  assert.deepEqual(drained.audited,drained.published)
  assert.deepEqual(drained.audited,drained.committed)
})
