import assert from 'node:assert/strict'
import {test} from 'node:test'
import {mkdtemp,rm,readdir,rename,readFile,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {sha256,sealVersion,canonical} from 'digital-objects/durable-contract'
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

test('a managed roll must not stall a new journal cut or acknowledge unpublished sink bytes',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dotdo-joint-'))
  const token=crypto.randomUUID()
  const config=validateDefinition({expires:Date.now()+120000,spaces:[scope],transport:'journal',intake:'checkpoint',
    principals:[{actor:'writer',session:'joint',hash:sha256(token),scopes:[scope],operate:true,write:true}]})
  const dev=await local(dir,config,0,true)
  t.after(async()=>{await dev.close();await rm(dir,{recursive:true,force:true})})
  const client=connect(dev.url,token)
  const owner=client.owner(scope,scope.owners[0])
  const store=join(dir,'archive')
  const write=(i:number)=>owner.mutate({type:'Book',id:String(i),key:'book'+i,act:'book'+i,event:'save',
    step:0,data:JSON.stringify({chapter:i})})
  const first=await write(1)
  await client.sync(scope)
  const known=new Set(await readdir(store))
  const next=await write(2)
  // Flush without publishing the second row. Withhold only its artifact.
  await assert.rejects(client.sync(scope,{failBeforeHead:true}),/injected/)
  const absent=(await readdir(store)).filter(f=>!known.has(f)&&f.endsWith('.ndjson'))
  assert.equal(absent.length,1)
  const file=join(store,absent[0])
  await rename(file,join(dir,'out'))
  const last=await write(3)
  const options={managed:true,repair:false,compact:true}
  await assert.rejects(client.advance(scope,{...options,failBeforeHead:true}),/injected/)
  assert.equal((await owner.status()).published.digest,first.digest)
  const {pin,meter}=await client.advance(scope,options)
  assert.equal(pin.heads[0].digest,last.digest)
  assert.equal(meter.source.accepted,2)
  const debt=await owner.status()
  assert.equal(debt.audited.digest,first.digest)
  assert.equal(debt.published.digest,last.digest)
  assert.equal(debt.pending,2)
  await assert.rejects(client.sync(scope,{repair:false}),/missing sink/)
  assert.equal((await client.query([scope],{kind:'point',type:'Book',id:'2'},{atLeast:[next]})).rows.length,1)
  await rename(join(dir,'out'),file)
  const done=await client.advance(scope,options)
  assert.equal(done.meter.source.accepted,0)
  assert.equal((await owner.status()).pending,0)

  // Substitute a self-consistent managed row for a real journal change,
  // with a missing tail so a comparison only at the final head cannot help.
  const prior=new Set(await readdir(store))
  await write(4)
  await assert.rejects(client.sync(scope,{failBeforeHead:true}),/injected/)
  const fourth=(await readdir(store)).find(f=>!prior.has(f)&&f.endsWith('.ndjson'))!
  const {digest,h,schema,...fields}=JSON.parse(await readFile(join(store,fourth),'utf8'))
  const forged=canonical(sealVersion({...fields,data:'{"chapter":400}'}))+'\n'
  await rename(join(store,fourth),join(dir,'fourth'))
  const key=join(store,sha256(forged)+'.ndjson')
  await writeFile(key,forged,{flag:'wx'})
  const beforeLast=new Set(await readdir(store))
  await write(5)
  await assert.rejects(client.sync(scope,{failBeforeHead:true}),/conflicting|digest chain/)
  const fifth=(await readdir(store)).find(f=>!beforeLast.has(f)&&f.endsWith('.ndjson'))!
  await rename(join(store,fifth),join(dir,'fifth'))
  await assert.rejects(client.advance(scope,options),/conflicting replay/)
  assert.equal((await owner.status()).published.digest,last.digest)
  assert.equal((await owner.status()).pending,2)
  await rm(key)
  await rename(join(dir,'fourth'),join(store,fourth))
  await rename(join(dir,'fifth'),join(store,fifth))
  assert.equal((await client.advance(scope,options)).meter.source.accepted,2)
  assert.equal((await owner.status()).pending,0)
})
