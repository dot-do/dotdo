import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtemp,readFile,readdir,rename,rm,stat,symlink,unlink,utimes,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test,type TestContext} from 'node:test'
import {Request} from 'miniflare'
import {canonical} from 'digital-objects/durable-contract'
import {archive} from '../src/archive.ts'
import {Inventory} from '../src/archive-inventory.ts'
import {next,source} from './projection/fixtures.ts'

const key=(body:string)=>createHash('sha256').update(body).digest('hex')+'.ndjson'
const first=next(source('archive'),{content:'edition 1'})
const a=canonical(first)+'\n'
const b=canonical(next(first,{content:'edition 2'}))+'\n'
const corrupt=a.replace('edition 1','edition 0')

async function setup(t:TestContext,handles:number) {
  const dir=await mkdtemp(join(tmpdir(),'archive-test-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const prior=process.env.DOTDO_ARCHIVE_HANDLES
  process.env.DOTDO_ARCHIVE_HANDLES=String(handles)
  const inventory=new Inventory()
  const live=await archive(dir)
  if (prior===undefined) delete process.env.DOTDO_ARCHIVE_HANDLES
  else process.env.DOTDO_ARCHIVE_HANDLES=prior
  const open=async(service=live)=>{
    const call=(path:string,body?:string)=>service(new Request('https://archive.local/'+path,
      body===undefined?{}:{method:'POST',body}))
    const list=async()=>{
      const reply=await call('inventory')
      assert.equal(reply.status,200)
      return await reply.json()
    }
    return {call,list}
  }
  return {dir,inventory,...await open(),restart:async()=>open(await archive(dir))}
}

for (const handles of [0,32]) {
  test('archive persists out-of-order deliveries and simultaneous retries, handles='+handles,async t=>{
    const {dir,call,list,restart}=await setup(t,handles)
    // Simulate an interrupted temporary write and an unlinked crash remnant.
    await writeFile(join(dir,'.interrupted.tmp'),a.slice(0,100))
    assert.deepEqual(await list(),[])
    for (const body of [b,a]) {
      const replies=await Promise.all([call('batches',body),call('batches',body),call('batches',body)])
      for (const reply of replies) {
        assert.equal(reply.status,200)
        assert.deepEqual(await reply.json(),{key:key(body)})
      }
      assert.equal(await readFile(join(dir,key(body)),'utf8'),body)
    }
    const files=[key(a),key(b)].sort()
    assert.deepEqual(await list(),files)
    const cold=await restart()
    assert.deepEqual(await cold.list(),files)
    assert.equal(await (await cold.call('read',JSON.stringify([key(b),key(a)]))).text(),b+a)
    assert.deepEqual((await readdir(dir)).sort(),['.interrupted.tmp',...files])
    assert.equal((await call('batches',a.trimEnd())).status,409)
    assert.equal((await call('read','["../bad"]')).status,400)
  })

  test('archive checks byte replacement, disappearance and name collisions, handles='+handles,async t=>{
    const {dir,call,list,restart}=await setup(t,handles)
    const path=join(dir,key(a))
    assert.equal((await call('batches',a)).status,200)
    assert.deepEqual(await list(),[key(a)])
    assert.deepEqual(await list(),[key(a)])
    const before=await stat(path)
    assert.equal(corrupt.length,a.length)
    for (const replace of [false,true]) {
      const temp=replace ? join(dir,'replacement') : path
      await writeFile(temp,corrupt)
      await utimes(temp,before.atime,before.mtime)
      if (replace) await rename(temp,path)
      assert.equal((await call('inventory')).status,409)
      assert.equal((await call('read',JSON.stringify([key(a)]))).status,409)
      assert.equal((await call(key(a))).status,409)
      assert.equal((await call('batches',a)).status,409)
      assert.equal(await readFile(path,'utf8'),corrupt)
      assert.equal((await (await restart()).call('inventory')).status,409)
      await writeFile(path,a)
      assert.deepEqual(await list(),[key(a)])
    }
    await rename(path,join(dir,'held'))
    assert.deepEqual(await list(),[])
    assert.equal((await call('read',JSON.stringify([key(a)]))).status,409)
    await symlink(join(dir,'held'),path)
    for (const action of [()=>call('inventory'),()=>call(key(a)),()=>call('batches',a)]) {
      assert.equal((await action()).status,409)
    }
    await unlink(path)
    await rename(join(dir,'held'),path)
    assert.deepEqual(await list(),[key(a)])
  })
}

test('the final pass catches changes behind an in-flight inventory and tolerates later arrivals',async t=>{
  const {dir,inventory,list}=await setup(t,4)
  const files=[key(a)]
  await writeFile(join(dir,key(a)),a)
  for (let i=1;i<65;i++) {
    const body=canonical(next(source(String(i))))+'\n'
    await writeFile(join(dir,key(body)),body)
    files.push(key(body))
  }
  const path=join(dir,key(a))
  // verify hashes 32 entries synchronously, then yields. Change the already
  // scanned first entry during that yield, before the next page.
  const {writeFileSync,unlinkSync}=await import('node:fs')
  for (const change of [()=>writeFileSync(path,corrupt),()=>unlinkSync(path)]) {
    const reading=inventory.verify(dir,files)
    change()
    await assert.rejects(reading,/changed|ENOENT/)
    await writeFile(path,a)
    await inventory.verify(dir,files)
  }
  const reading=inventory.verify(dir,files)
  writeFileSync(join(dir,key(b)),b)
  await reading
  assert.deepEqual(await list(),[...files,key(b)].sort())
  await assert.rejects(inventory.verify(dir,Array(8193).fill(key(a))),/archive_budget/)
})

test('warm descriptors skip reopen, and EMFILE shrinks the cache without skipping bytes',async t=>{
  const {dir,inventory}=await setup(t,3)
  const {default:fs}=await import('node:fs')
  const {syncBuiltinESMExports}=await import('node:module')
  const bodies=[a,b,a+b]
  const files=bodies.map(key)
  for (const body of bodies) await writeFile(join(dir,key(body)),body)
  const open=fs.openSync
  let attempts=0
  const trace=t.mock.method(fs,'openSync',(...args:Parameters<typeof open>)=>{
    if (String(args[0]).startsWith(dir+'/') && ++attempts===3) {
      throw Object.assign(Error('limit'),{code:'EMFILE'})
    }
    return open(...args)
  })
  syncBuiltinESMExports()
  try {
    await inventory.verify(dir,files.slice(0,2))
    await inventory.verify(dir,files.slice(0,2))
    assert.equal(attempts,2)
    await inventory.verify(dir,files)
    assert.equal(attempts,4)
    await inventory.verify(dir,files)
    assert.equal(attempts,6)
    await writeFile(join(dir,key(b)),corrupt)
    await assert.rejects(inventory.verify(dir,files),/corrupt/)
  } finally {
    trace.mock.restore()
    syncBuiltinESMExports()
  }
})
