import assert from 'node:assert/strict'
import {once} from 'node:events'
import {writeFileSync} from 'node:fs'
import {mkdtemp,mkdir,readFile,rename,rm,stat,symlink,truncate,unlink,utimes,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test,type TestContext} from 'node:test'
import {setTimeout as sleep} from 'node:timers/promises'
import type {Worker} from 'node:worker_threads'
import {Request} from 'miniflare'
import {canonical,sha256} from 'digital-objects/durable-contract'
import {archive} from '../src/archive.ts'
import {threadedArchive} from './archive-thread.ts'
import {next,source} from './projection/fixtures.ts'

const body=canonical(next(source('test'),{content:'edition 1'}))+'\n'
const changed=body.replace('edition 1','edition 2')
const key=sha256(body)+'.ndjson'
const url='https://archive.local/'

async function setup(t:TestContext,threaded=true,handles='16') {
  const dir=await mkdtemp(join(tmpdir(),'archive-thread-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const path=join(dir,key)
  const workers:Worker[]=[]
  const record=(worker:Worker)=>{workers.push(worker)}
  process.on('worker',record)
  t.after(()=>{process.off('worker',record)})
  const prior=process.env.DOTDO_ARCHIVE_HANDLES
  process.env.DOTDO_ARCHIVE_HANDLES=handles
  try {
    const service=await (threaded?threadedArchive:archive)(dir)
    const call=(part='inventory',input?:string)=>service(new Request(url+part,
      input===undefined?{}:{method:'POST',body:input}))
    return {dir,path,call,workers}
  } finally {
    if(prior===undefined) delete process.env.DOTDO_ARCHIVE_HANDLES
    else process.env.DOTDO_ARCHIVE_HANDLES=prior
  }
}

test('only opted-in inventory requests start a worker, all other operations remain local',async t=>{
  const base=await setup(t,false)
  assert.deepEqual(await (await base.call()).json(),[])
  assert.equal(base.workers.length,0)
  const {call,workers}=await setup(t)
  assert.equal((await call('batches',body)).status,200)
  assert.equal(await (await call(key)).text(),body)
  assert.deepEqual(await (await call('batches')).json(),[key])
  assert.equal(await (await call('read',JSON.stringify([key]))).text(),body)
  assert.equal(workers.length,0)
  const reply=await call('inventory?dir=../other&key=other')
  assert.equal(reply.headers.get('content-type'),'application/json')
  assert.deepEqual(await reply.json(),[key])
  const later=canonical(next(source('other')))+'\n'
  assert.equal((await call('batches',later)).status,200)
  assert.deepEqual(await (await call()).json(),[key,sha256(later)+'.ndjson'].sort())
  assert.equal(workers.length,1)
})

test('queue is bounded and every admitted request reads fresh bytes after its predecessor',async t=>{
  const {path,call,workers}=await setup(t)
  await writeFile(path,body)
  assert.equal((await call()).status,200)
  const worker=workers[0]
  // This synchronous observer runs before the waiting request is dequeued.
  worker.once('message',()=>writeFileSync(path,changed))
  const replies=await Promise.all(Array.from({length:6},()=>call()))
  assert.deepEqual(replies.map(r=>r.status),[200,409,409,409,503,503])
  assert.deepEqual(await replies[0].json(),[key])
  await writeFile(path,body)
  assert.deepEqual(await (await call()).json(),[key])
  assert.equal(workers.length,1)
})

for(const handles of ['0','16']) {
  test('second scan detects backdated replacement, alias and oversize input, handles='+handles,async t=>{
    const {path,dir,call}=await setup(t,true,handles)
    await writeFile(path,body)
    await writeFile(join(dir,'.pending.tmp'),'ignored')
    assert.deepEqual(await (await call()).json(),[key])
    const before=await stat(path)
    for(const file of [path,join(dir,'replacement')]) {
      await writeFile(file,changed)
      await utimes(file,before.atime,before.mtime)
      if(file!==path) await rename(file,path)
      assert.equal((await call()).status,409)
      assert.equal((await call('batches',body)).status,409)
      assert.equal(await readFile(path,'utf8'),changed)
      await writeFile(path,body)
      assert.deepEqual(await (await call()).json(),[key])
    }
    const held=join(dir,'held')
    await rename(path,held)
    assert.deepEqual(await (await call()).json(),[])
    assert.equal((await call(key)).status,409)
    await symlink(held,path)
    assert.equal((await call()).status,409)
    await unlink(path)
    await rename(held,path)
    await truncate(path,(16<<20)+1)
    assert.equal((await call()).status,413)
  })
}

test('a worker cannot silently switch its registered directory or carry descriptor state across services',async t=>{
  const a=await setup(t),b=await setup(t)
  await writeFile(a.path,body)
  assert.deepEqual(await (await a.call()).json(),[key])
  const original=a.workers[0]
  assert.deepEqual(await (await b.call()).json(),[])
  assert.equal(original.threadId,-1)
  const other=a.dir+'-old'
  await rename(a.dir,other)
  t.after(()=>rm(other,{recursive:true,force:true}))
  await mkdir(a.dir)
  assert.equal((await a.call()).status,409)
  assert.deepEqual(await (await b.call()).json(),[])
})

test('worker loss rejects the pending call, a replacement starts an independent scan',async t=>{
  const {path,call,workers}=await setup(t)
  await writeFile(path,body)
  const launched=once(process,'worker')
  const pending=call()
  const [worker]=await launched as [Worker]
  await worker.terminate()
  assert.equal((await pending).status,503)
  await writeFile(path,changed)
  assert.equal((await call()).status,409)
  assert.equal(workers.length,2)
})

test('idle worker releases its thread and retained descriptors, then rechecks on restart',async t=>{
  const {path,call,workers}=await setup(t)
  await writeFile(path,body)
  assert.deepEqual(await (await call()).json(),[key])
  const worker=workers[0]
  const cancel=new AbortController()
  try {
    await Promise.race([once(worker,'exit'),sleep(7000,undefined,{signal:cancel.signal})])
  } finally {cancel.abort()}
  assert.equal(worker.threadId,-1)
  await writeFile(path,changed)
  assert.equal((await call()).status,409)
  assert.equal(workers.length,2)
})
