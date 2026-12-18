import {test} from 'node:test'
import assert from 'node:assert/strict'
import {gzipSync} from 'node:zlib'
import {mkdtemp,readdir,rename,rm,truncate,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {canonical,sealVersion,ZERO,type Version} from 'digital-objects/durable-contract'
import {checkRestoreArchive,checkRoom} from '../../src/restore-archive.ts'
import {sealedMeter} from '../../src/sealed.ts'
import {connect} from '../../src/client.ts'
import {identity,writer} from '../../src/definition.ts'
import {posters,start} from '../start.ts'

const owner=posters.owners[0]
const change={type:'Entry',id:'1',event:'edit',act:'a',key:'a',step:0,data:'{}'}
const growth={rows:3,raw:2500,wrapped:3100}
const bytes=16<<20
const budget=/restore_archive_budget/
const unavailable=/restore_archive_unavailable/

test('reserve room for cold inventory, decoded data and repeated sealed references',()=>{
  for(const local of [true,false]) {
    const copies=local ? 2 : 5
    const files=(local ? 8192 : 512)-copies*growth.rows
    const used=bytes-copies*(local ? growth.raw : growth.wrapped)
    checkRoom(growth,local,files,used)
    assert.throws(()=>checkRoom(growth,local,files+1,used),budget)
    assert.throws(()=>checkRoom(growth,local,files,used+1),budget)
  }
  const meter={...sealedMeter(),expandedRows:32768-15,getAttempts:512-15,getBytes:bytes-5*growth.raw}
  checkRoom(growth,false,1,100,meter)
  for(const name of ['expandedRows','getAttempts','getBytes'] as const) {
    assert.throws(()=>checkRoom(growth,false,1,100,{...meter,[name]:meter[name]+1}),budget)
  }
})

const row=sealVersion({...identity(posters),owner,gen:1,epoch:1,obj:'source',seq:'1',prev:ZERO,ts:1,
  actor:'a',session:'s',act:'a',step:0,source:'source',type:'Entry',id:'1',event:'create',
  deleted:0,rels:[],data:'{}',content:''})
type Archive=Parameters<typeof checkRestoreArchive>[0]
function hosted(rows:Version[],change?:'lost'|'changed'|'truncated'|'over') {
  const raw=gzipSync(rows.map(v=>JSON.stringify({payload:canonical(v)})).join('\n')+'\n')
  const file={key:'inbox/batch.gz',version:'1',etag:'same',size:raw.byteLength}
  let listed=false
  const INDEX={
    async list(){
      const changed=listed && change==='changed'
      listed=true
      return {objects:change==='over' ? Array(500).fill(file) : [{...file,version:changed?'2':'1'}],
        truncated:change==='truncated'}
    },
    async get(){
      return change==='lost' ? null : {...file,body:new Response(new Uint8Array(raw)).body}
    },
  }
  return {INDEX,DEFINITION:{intake:'checkpoint'}} as unknown as Archive
}

test('ignore cached coverage on reset and check complete neighboring chains against compressed rolls',async()=>{
  const {digest:_,...fields}=row
  const neighbor=sealVersion({...fields,owner:'other',obj:'other'})
  const last=sealVersion({...fields,owner:'other',obj:'other',seq:'2',prev:neighbor.digest})
  const heads=[row,last]
  const full=[last,row,neighbor,row]
  await checkRestoreArchive(hosted(full),heads,growth)
  const retired={expected:row,verified:[row]}
  await checkRestoreArchive(hosted([neighbor,last]),heads,growth,retired)
  const conflict=sealVersion({...fields,data:'{"changed":true}'})
  await assert.rejects(checkRestoreArchive(hosted([neighbor,last,conflict]),heads,growth,retired),unavailable)
  await assert.rejects(checkRestoreArchive(hosted([last]),heads,growth,retired),unavailable)
  await assert.rejects(checkRestoreArchive(hosted([row,last]),heads,growth),unavailable)
  await assert.rejects(checkRestoreArchive(hosted([...full,sealVersion({...fields,data:'{"x":1}'})]),heads,growth),unavailable)
  for(const change of ['lost','changed'] as const)
    await assert.rejects(checkRestoreArchive(hosted(full,change),heads,growth),unavailable)
  for(const change of ['over','truncated'] as const)
    await assert.rejects(checkRestoreArchive(hosted(full,change),heads,growth),budget)
  await assert.rejects(checkRestoreArchive(hosted(full),[row,{...last,seq:'32769'}],growth),budget)
})

test('a pending hidden namespace prevents a restore until the shared archive drains',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dotdo-shared-restore-'))
  const other={...posters,tenant:'private'}
  const dev=await start(dir,[posters,other],[posters],'checkpoint')
  t.after(async()=>{try{await dev.close()} finally{await rm(dir,{recursive:true,force:true})}})
  const app=connect(dev.url,dev.token)
  const admin=connect(dev.url,dev.admin)
  const source=app.owner(posters,owner)
  await source.mutate(change)
  const pin=await app.sync(posters)
  const expected=pin.heads[0]
  const request={owner,expected,commit:pin.commit}
  await admin.owner(other,owner).mutate(change)
  await assert.rejects(app.owner(other,owner).status(),/forbidden/)
  await assert.rejects(app.restore(posters,request),/^Error: restore_requires_drain$/)
  const [record]=await app.inventory(posters) as {active:boolean,restore?:unknown,retired:unknown[]}[]
  assert(record.active && !record.restore && record.retired.length===0)
  const stillWritable=await source.mutate({...change,key:'b',act:'b',expectedHead:expected})
  assert.equal(stillWritable.obj,expected.obj)
  const hidden=await admin.sync(other)
  const current=await app.sync(posters)
  const restored=await app.restore(posters,{...request,expected:current.heads[0]})
  assert.equal(restored.heads[0].gen,2)
  assert.deepEqual((await admin.owner(other,owner).status()).committed,hidden.heads[0])
})

test('cold restore can use the retiring owner archive, never a missing neighbor log',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dotdo-cold-budget-'))
  const space={...posters,owners:[owner,'other'],order:'vector' as const}
  const dev=await start(dir,[space],[space],'checkpoint')
  t.after(async()=>{try{await dev.close()} finally{await rm(dir,{recursive:true,force:true})}})
  const app=connect(dev.url,dev.token)
  const archive=join(dir,'archive')
  const paths=async()=> (await readdir(archive)).filter(name=>name.endsWith('.ndjson')).map(name=>join(archive,name))
  const seed=async(name:string)=>{
    let id='1'
    while(writer(space,change.type,id)!==name) id+='x'
    await app.owner(space,name).mutate({...change,id})
    return app.sync(space)
  }
  await seed(owner)
  const [first]=await paths()
  const pin=await seed('other')
  const second=(await paths()).find(name=>name!==first)!
  const expected=pin.heads.find(head=>head.owner===owner)!
  const request={owner,expected,commit:pin.commit}
  const saved=join(dir,'held')
  await rename(second,saved)
  // A sparse oversized file triggers the byte guard before body allocation.
  await writeFile(second,'',{flag:'wx'})
  await truncate(second,(16<<20)+1)
  await assert.rejects(app.restore(space,request),budget)
  await rm(second)
  await assert.rejects(app.restore(space,request),unavailable)
  const [record]=await app.inventory(space) as {active:boolean,restore?:unknown,retired:unknown[]}[]
  assert(record.active && !record.restore && record.retired.length===0)
  assert.deepEqual((await app.owner(space,owner).status()).committed,expected)
  await rename(saved,second)
  // The retiring owner's completely audited journal is archived separately
  // before the fence. The surviving writer still needs its actual sink file.
  await rename(first,join(dir,'held-first'))
  await assert.rejects(app.restore(space,{...request,stopAfter:'lost_fence'}),/injected_lost_fence/)
  const replacement=await app.restore(space,request)
  assert.equal(replacement.heads.find(head=>head.owner===owner)?.gen,2)
  assert.deepEqual(replacement.heads.find(head=>head.owner==='other'),pin.heads.find(head=>head.owner==='other'))
  assert.equal((await app.query([space],{kind:'where',where:{}})).rows.length,2)
})
