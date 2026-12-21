import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {build} from 'esbuild'
import {sha256,type Head} from 'digital-objects/durable-contract'
import {connect} from '../src/client.ts'
import {type Space} from '../src/definition.ts'
import {local} from '../src/local.ts'
import {posters} from './start.ts'

test('wake requires a trusted bundle, one strict owner and a scoped batch writer',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dotdo-wake-'))
  const hidden={...posters,tenant:'hidden'}
  const vector:Space={...posters,branch:'vector',order:'vector'}
  const write=crypto.randomUUID(),read=crypto.randomUUID()
  const definition={expires:Date.now()+120000,spaces:[posters,hidden,vector],batch:true,principals:[
    {actor:'executor',session:'one',scopes:[posters,vector],hash:sha256(write),write:true,operate:false},
    {actor:'observer',session:'two',scopes:[posters],hash:sha256(read),write:false,operate:true}]}
  let dev=await local(dir,definition)
  t.after(async()=>{await dev.close();await rm(dir,{recursive:true,force:true})})
  const request={scope:posters,owner:posters.owners[0],through:123}
  async function wake(change={},token:string=write) {
    const response=await fetch(new URL('/v1/wake',dev.url),{method:'POST',redirect:'error',
      headers:{authorization:'Bearer '+token,'content-type':'application/json'},
      body:JSON.stringify({...request,...change})})
    if (!response.ok) throw Error(await response.text())
    return response.json()
  }
  await assert.rejects(wake(),/invalid_request/)
  await dev.close()
  const bundle=await build({entryPoints:[join(import.meta.dirname,'wake-fixture.ts')],bundle:true,
    external:['cloudflare:*','node:*'],write:false,format:'esm',platform:'neutral',conditions:['browser']})
  const script=bundle.outputFiles[0].text
  dev=await local(dir,{...definition,batch:false},0,false,script)
  await assert.rejects(wake(),/forbidden/)
  await dev.close()
  let output=''
  dev=await local(dir,definition,0,false,script,{},(stdout,stderr)=>{
    for (const stream of [stdout,stderr]) stream.on('data',chunk=>{output+=chunk})
  })
  await assert.rejects(wake({},read),/forbidden/)
  await assert.rejects(wake({},'invalid'),/forbidden/)
  for (const change of [{scope:hidden},{scope:vector},{owner:'other'}])
    await assert.rejects(wake(change),/forbidden/)
  for (const through of [0,-1,0.5,Number.MAX_SAFE_INTEGER+1,'1',null,undefined])
    await assert.rejects(wake({through}),/invalid_request/)
  for (const extra of [{key:'R1'},{code:'x'},{actor:'forged'},{session:'forged'}])
    await assert.rejects(wake(extra),/invalid_request/)
  const observer=connect(dev.url,read)
  const owner=observer.owner(posters,request.owner)
  assert.equal((await owner.status()).receipts,0)
  assert.deepEqual(await wake(),{accepted:1,more:true})
  const row=await owner.get('Wake','one')
  assert.deepEqual([row?.actor,row?.session,row?.data],['executor','one','{"through":123}'])
  assert.deepEqual(await wake(),{accepted:0,more:false})
  const status=await owner.status()
  assert.equal(status.receipts,1)
  const inventory=async()=> (await observer.inventory(posters) as {
    committedFloor:Head,observations:{colo:string,operations:number}[]
  }[])[0]
  const entry=await inventory()
  assert.deepEqual(entry.committedFloor,status.committed)
  const ingress=entry.observations.filter(o=>o.colo.startsWith('ingress:'))
  assert.deepEqual(ingress.map(o=>o.operations),[1])
  // The second write succeeds but the gateway never sees the reply to confirm it.
  await assert.rejects(wake({through:124}),/lost_reply/)
  const afterLoss=await owner.status()
  assert.equal(afterLoss.receipts,2)
  assert.equal(afterLoss.committed.seq,'2')
  for (const [through,error] of [[125,/invalid_result/],[126,/invalid_head/],[127,/fenced/],
      [128,/invalid_result/],[129,/invalid_result/],[130,/owner_rollback/]] as const) {
    await assert.rejects(wake({through}),error)
    assert.deepEqual((await inventory()).committedFloor,status.committed)
  }
  assert.deepEqual(await wake({through:124}),{accepted:0,more:false})
  assert.deepEqual((await inventory()).committedFloor,afterLoss.committed)
  assert.equal((await owner.status()).receipts,2)
  await dev.close()
  assert.equal(output.split('fixture-owner-wake').length-1,10)
})
