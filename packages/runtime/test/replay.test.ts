import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp, readFile, readdir, rename, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {connect} from '../src/client.ts'
import {posters,start} from './start.ts'
import {identity,writer,type Space} from '../src/definition.ts'
import {auditHistory} from './oracle/history.ts'
import {openFileAudit} from './oracle/archive.ts'
import {verifyShadow} from './oracle/shadow.ts'
import type {Query} from '../src/projection/index.ts'

const live:Space = {...posters,order:'vector',owners:['east','west']}
const other = {...posters,ns:'catalog.example'}
const variant = {...live,branch:'experiment',variant:'B'}
const hidden = {...live,tenant:'hidden'}
const spaces = [live,variant,other,hidden]
const granted = [live,variant,other]
const dataset = 'https://schema.org.ai/Dataset'
const repo = 'https://github.com/vercel/next.js'
const links = [dataset,repo].map(ref=>({verb:'about',ref,deleted:0 as const}))
const query:Query = {kind:'incoming',target:dataset}
const probes:Query[] = [query,{kind:'incoming',target:'https://github.com/vercel',match:'base'},
  {kind:'incoming',target:'https://github.com/ver',match:'base'},{kind:'incoming',target:'github.com',match:'domain'},
  {kind:'where',where:{price:1}},{kind:'where',where:{price:'1'}},{kind:'outgoing',id:'0'},{kind:'point',id:'0'}]

for (const mode of ['scan','checkpoint'] as const) test(mode+' two-owner cut survives lost middle and tail, cold rebuild, reverse lag and publication failure', async t=>{
  const dir = await mkdtemp(join(tmpdir(),'dotdo-intake-'))
  let dev = await start(dir,spaces,granted,mode)
  t.after(async()=>{await dev.close();await rm(dir,{recursive:true,force:true})})
  let app = connect(dev.url,dev.token)
  const admin = connect(dev.url,dev.admin)
  const client = (space:Space,id:string) => (space===hidden?admin:app).owner(space,writer(space,'Post',id))
  const a='0'
  let b='1'
  while (writer(live,'Post',a)===writer(live,'Post',b)) b=String(Number(b)+1)
  const seed = (s:Space,id:string) => client(s,id).mutate({type:'Post',id,act:'create:'+id,step:0,
    key:'create:'+id,event:'create',data:id===a?'{"price":1}':'{"price":"1"}',rels:links,expected:'0'})
  const first = await seed(live,a)
  await seed(live,b)
  for (const s of [other,hidden,variant]) { await seed(s,a); await admin.sync(s) }
  await assert.rejects(app.query([live],query,{atLeast:[first]}),/unavailable/)
  const base = await app.sync(live)
  assert.equal(base.heads.length,2)
  assert.equal((await app.query([live],query,{atLeast:[first]})).rows.length,2)
  assert.equal((await app.query([live,other],query)).rows.length,3)
  await assert.rejects(app.query([live,hidden],query),/forbidden/)
  await assert.rejects(app.query([hidden],query,{asOf:[base.commit]}),/forbidden/)
  await assert.rejects(connect(dev.url,dev.read).sync(live),/forbidden/)
  await assert.rejects(connect(dev.url,'invalid').query([live],query),/forbidden/)
  const owner=client(live,a)
  await owner.mutate({type:'Post',id:a,act:'update',step:0,key:'update',event:'update',data:'{"price":2,"unicode":"�"}'})
  await app.sync(live,{reverse:false})
  const unlink=await owner.mutate({type:'Post',id:a,act:'unlink',step:0,key:'unlink',event:'unlink',
    rels:[{...links[0],deleted:1}]})
  await assert.rejects(app.sync(live,{failBeforeHead:true}),/injected/)
  await assert.rejects(app.query([live],query,{atLeast:[unlink]}),/unavailable/)
  assert.equal((await app.query([live],query)).rows.length,2)
  await app.sync(live,{reverse:false})
  assert.equal((await app.query([live],query)).rows.length,1)
  assert.equal((await app.query([live],query,{asOf:[base.commit]})).rows.length,2)
  const defaults={point:null,where:null,outgoing:null,incoming:null}
  assert.deepEqual(await app.readPins(live),defaults)
  await assert.rejects(connect(dev.url,dev.read).readPins(live),/forbidden/)
  await assert.rejects(app.readPins(hidden),/forbidden/)
  await app.setReadPin(live,'incoming',base.commit,null)
  assert.deepEqual(await app.readPins(live),{...defaults,incoming:base.commit})
  assert.deepEqual(await app.readPins(variant),defaults)
  await assert.rejects(app.setReadPin(live,'incoming',null,null),/flag_conflict/)
  await assert.rejects(connect(dev.url,dev.read).setReadPin(live,'incoming',null,base.commit),/forbidden/)
  assert.equal((await app.query([live],query)).rows.length,2)
  await assert.rejects(app.query([live],query,{atLeast:[unlink]}),/unavailable/)
  await client(live,b).mutate({type:'Post',id:b,act:'delete',step:0,key:'delete',event:'delete',deleted:1})
  const pin=await app.sync(live,{compact:true,reverse:false})
  assert.equal((await app.query([live],query)).pins[0].commit,base.commit)
  assert.equal((await app.query([live],{kind:'point',id:b})).rows.length,0)
  assert.equal((await client(live,b).get('Post',b))?.deleted,1)
  await app.setReadPin(live,'incoming',null,base.commit)
  assert.deepEqual(await app.readPins(live),defaults)
  assert.equal((await app.query([live],query)).rows.length,0)
  const history=(await Promise.all(live.owners.map(o=>app.owner(live,o).history()))).flat()
  const model=auditHistory(pin.heads,history)
  const verify=async()=>verifyShadow(model,[identity(live)],q=>app.query([live],q),probes)
  const report=await verify()
  assert.equal(report.deletedDocuments,1)
  assert.equal(report.deletedEdges,3)
  const archive=join(dir,'archive')
  const raw=openFileAudit(model,'local')
  for (const name of await readdir(archive)) {
    const bytes=await readFile(join(archive,name))
    const row=JSON.parse(bytes.toString().split('\n')[0])
    if (row.tenant==='shop' && row.ns===live.ns && row.branch===live.branch) {
      raw.accept(name,bytes)
      if (row.event==='update' || row.event==='delete') await rename(join(archive,name),join(dir,name))
    }
  }
  assert.equal(raw.finish().complete,true)
  await assert.rejects(app.sync(live,{repair:false}),/missing sink intervals/)
  await dev.close()
  await rename(join(dir,'r2'),join(dir,'saved-index'))
  dev=await start(dir,spaces,granted,mode)
  app=connect(dev.url,dev.token)
  await assert.rejects(app.sync(live,{repair:false}),/missing sink intervals/)
  await app.sync(live,{compact:true})
  await verify()
  assert.equal((await app.owner(live,live.owners[0]).status()).pending,0)
  assert.equal((await app.inventory(live)).length,2)
  // An illegal byte can decode to exactly the same replacement character.
  // Both a full scan and the warm inventory must reject the actual byte change.
  const update=(await readdir(archive)).find(name=>name.endsWith('.ndjson'))
  assert(update)
  let checked=false
  for (const name of await readdir(archive)) {
    const path=join(archive,name)
    const bytes=await readFile(path)
    const offset=bytes.indexOf('�')
    if (offset<0) continue
    const corrupt=Buffer.concat([bytes.subarray(0,offset),Buffer.of(0xff),bytes.subarray(offset+3)])
    assert.equal(bytes.toString(),corrupt.toString())
    await writeFile(path,corrupt)
    await assert.rejects(app.sync(live),/archive checksum/)
    await writeFile(path,bytes)
    checked=true
    break
  }
  assert(checked)
  const file=update
  const content=await readFile(join(archive,file))
  await writeFile(join(archive,file),'corrupt')
  await assert.rejects(app.sync(live),/archive checksum/)
  await writeFile(join(archive,file),content)
  await verify()
})
