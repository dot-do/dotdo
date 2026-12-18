import assert from 'node:assert/strict'
import {once} from 'node:events'
import {writeFileSync} from 'node:fs'
import {mkdtemp,mkdir,readFile,readdir,rename,rm,stat,symlink,truncate,unlink,utimes,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test,type TestContext} from 'node:test'
import {setTimeout as sleep} from 'node:timers/promises'
import type {Worker} from 'node:worker_threads'
import {Request} from 'miniflare'
import {canonical,sha256} from 'digital-objects/durable-contract'
import {archive,type ArchiveScan} from '../src/archive.ts'
import {archiveError} from '../src/archive-stats.ts'
import {startLocal} from '../src/local.ts'
import {Inventory,reserveArchiveHandles} from '../src/archive-inventory.ts'
import {laneOf,inventoryHost,pinRoot} from '../src/archive-lanes.ts'
import {next,source} from './projection/fixtures.ts'

const key=(raw:string)=>sha256(raw)+'.ndjson'
const body=canonical(next(source('test'),{content:'edition 1'}))+'\n'
const changed=body.replace('edition 1','edition 2')
const other=Array.from({length:32},(_,i)=>canonical(next(source('other'),{content:String(i)}))+'\n')
  .find(raw=>laneOf(key(raw))!==laneOf(key(body)))!
const both=[key(body),key(other)].sort()
const url='https://archive.local/'

// Build an independent fixture with one file for every possible first nibble.
const nibbles=new Map<string,string>()
for(let i=0;i<512 && nibbles.size<16;i++) {
  const raw=canonical(next(source('quarter'),{content:'item '+i}))+'\n'
  nibbles.set(key(raw)[0],raw)
}
const ordered=[...nibbles.keys()].sort().map(n=>nibbles.get(n)!)

async function setup(t:TestContext,lanes='2',handles='16') {
  const dir=await mkdtemp(join(tmpdir(),'archive-lanes-'))
  let release:(()=>Promise<void>)|undefined
  t.after(async()=>{await release?.(); await rm(dir,{recursive:true,force:true})})
  const path=join(dir,key(body))
  const workers:Worker[]=[]
  const add=(worker:Worker)=>{workers.push(worker)}
  process.on('worker',add)
  t.after(()=>{process.off('worker',add)})
  const {DOTDO_ARCHIVE_LANES:previous,DOTDO_ARCHIVE_HANDLES:prior}=process.env
  process.env.DOTDO_ARCHIVE_LANES=lanes
  process.env.DOTDO_ARCHIVE_HANDLES=handles
  try {
    const scans:ArchiveScan[]=[]
    const service=await archive(dir,{archiveDiagnostics:true,onArchiveScan:s=>scans.push(s)})
    release=service.close
    const call=(part='inventory',input?:string,signal?:AbortSignal)=>service(new Request(url+part,
      input===undefined?{signal}:{method:'POST',body:input,signal}))
    return {dir,path,workers,call,service,scans,close:service.close,stats:service.archiveStats}
  } finally {
    if(previous===undefined) delete process.env.DOTDO_ARCHIVE_LANES
    else process.env.DOTDO_ARCHIVE_LANES=previous
    if(prior===undefined) delete process.env.DOTDO_ARCHIVE_HANDLES
    else process.env.DOTDO_ARCHIVE_HANDLES=prior
  }
}

test('only explicitly enabled inventory starts lanes, with no request-controlled path',async t=>{
  const basic=await setup(t,'1')
  assert.deepEqual(await (await basic.call()).json(),[])
  assert.equal(basic.workers.length,0)
  await assert.rejects(setup(t,'3'),/invalid_archive_lanes/)
  const {workers,call}=await setup(t)
  for(const raw of [other,body,body]) assert.equal((await call('batches',raw)).status,200)
  assert.deepEqual(await (await call('batches')).json(),both)
  assert.equal(await (await call(key(body))).text(),body)
  assert.equal(await (await call('read',JSON.stringify([key(other)]))).text(),other)
  assert.equal(workers.length,0)
  assert.deepEqual(await (await call('inventory?dir=../&key=bad')).json(),both)
  assert.deepEqual(await (await call()).json(),both)
  assert.equal(workers.length,2)
})

for(const handles of ['0','3']) {
  test('every inventory rehashes same-length backdated replacements, handles='+handles,async t=>{
    const {path,dir,call}=await setup(t,'2',handles)
    await writeFile(path,body)
    await writeFile(join(dir,'.orphan.tmp'),'ignored')
    assert.deepEqual(await (await call()).json(),[key(body)])
    const before=await stat(path)
    for(const file of [path,join(dir,'replacement')]) {
      await writeFile(file,changed)
      await utimes(file,before.atime,before.mtime)
      if(file!==path) await rename(file,path)
      assert.equal((await call()).status,409)
      assert.equal((await call('batches',body)).status,409)
      assert.equal(await readFile(path,'utf8'),changed)
      await writeFile(path,body)
      assert.deepEqual(await (await call()).json(),[key(body)])
    }
    const held=join(dir,'held')
    await rename(path,held)
    assert.deepEqual(await (await call()).json(),[])
    await symlink(held,path)
    assert.equal((await call()).status,409)
    await unlink(path)
    await rename(held,path)
    await truncate(path,(16<<20)+1)
    assert.equal((await call()).status,413)
  })
}

test('one global hash barrier before any second stat, including both non-empty lanes',async t=>{
  const {path,dir,call,workers}=await setup(t)
  await writeFile(path,body)
  await writeFile(join(dir,key(other)),other)
  assert.deepEqual(await (await call()).json(),both)
  const phases:string[]=[]
  for(const worker of workers) worker.on('message',([,phase,count])=>{
    phases.push(phase)
    if(phase==='hash') assert.equal(count,1)
    if(phases.length===2) writeFileSync(path,changed)
  })
  assert.equal((await call()).status,409)
  assert.deepEqual(phases.slice(0,2),['hash','hash'])
  await writeFile(path,body)
  assert.deepEqual(await (await call()).json(),both)
})

test('four complete and disjoint nibble groups share an odd lease and one global barrier',async t=>{
  const {dir,call,workers,stats,scans,close}=await setup(t,'4','7')
  const all=ordered.map(key)
  assert.equal(all.length,16)
  for(const [i,raw] of ordered.entries()) {
    assert.equal(laneOf(key(raw)),Math.floor(i/8))
    assert.equal(laneOf(key(raw),4),Math.floor(i/4))
    await writeFile(join(dir,key(raw)),raw)
  }
  assert.deepEqual(await (await call()).json(),all)
  assert.equal(workers.length,4)
  assert.equal(stats().peakReserved,7)
  assert.throws(()=>reserveArchiveHandles(1),/archive_unavailable/)
  const expected=[0,4,8,12].map(i=>({
    files:4,bytes:Buffer.byteLength(ordered.slice(i,i+4).join(''))
  }))
  assert.deepEqual(scans[0].perLane,expected)
  const phases:string[]=[]
  let first=-1
  for(const [i,worker] of workers.entries()) worker.on('message',([,phase,count])=>{
    phases.push(phase)
    if(phase==='hash') assert.equal(count,4)
    if(first<0) first=i
    // Change a file hashed by the earliest lane after the last reply but
    // before the host can send any stat request. No partial prefix may pass.
    if(phases.length===4) writeFileSync(join(dir,all[first*4]),'changed')
  })
  assert.equal((await call()).status,409)
  assert.deepEqual(phases.slice(0,4),['hash','hash','hash','hash'])
  assert.equal(stats().hashBarriers,2)
  assert.equal(stats().statBarriers,1)
  assert.equal(stats().completed,1)
  assert.deepEqual(stats().perLane,expected)
  assert(workers.every(w=>w.threadId===-1))
  await writeFile(join(dir,all[first*4]),ordered[first*4])
  assert.deepEqual(await (await call()).json(),all)
  assert.equal(stats().poolRestarts,1)
  await close()
  assert(workers.every(w=>w.threadId===-1))
  const grant=reserveArchiveHandles(8192)
  try { assert.equal(grant.slots,8192) } finally {grant.release()}
})

test('queued requests relist later arrivals and enforce four outstanding',async t=>{
  const {path,call,workers,dir}=await setup(t)
  await writeFile(path,body)
  await call()
  workers[0].once('message',()=>writeFileSync(join(dir,key(other)),other))
  const results=await Promise.all(Array.from({length:6},()=>call()))
  assert.deepEqual(results.map(r=>r.status),[200,200,200,200,503,503])
  assert.deepEqual(await results[0].json(),[key(body)])
  for(const result of results.slice(1,4)) assert.deepEqual(await result.json(),both)
})

test('one resident pair across directories, root replacement fails closed',async t=>{
  const a=await setup(t),b=await setup(t)
  await writeFile(a.path,body)
  const [first,second]=await Promise.all([a.call(),b.call()])
  assert.deepEqual(await first.json(),[key(body)])
  assert.deepEqual(await second.json(),[])
  assert.equal(a.workers.length,4)
  assert(a.workers.slice(0,2).every(w=>w.threadId===-1))
  assert.throws(()=>reserveArchiveHandles(1),/archive_unavailable/)
  const moved=a.dir+'-old'
  await rename(a.dir,moved)
  t.after(()=>rm(moved,{recursive:true,force:true}))
  await mkdir(a.dir)
  await writeFile(a.path,body)
  for(const reply of await Promise.all([a.call(),a.call('batches'),a.call('batches',other),a.call(key(body)),
      a.call('read',JSON.stringify([key(body)]))])) assert.equal(reply.status,409)
  assert.deepEqual(await readdir(a.dir),[key(body)])
  assert.deepEqual(await (await b.call()).json(),[])
})

test('lost worker or stale acknowledgement invalidates the entire scan',async t=>{
  const {path,call,workers}=await setup(t)
  await writeFile(path,body)
  const launch=once(process,'worker')
  const pending=call()
  const [first]=await launch as [Worker]
  await first.terminate()
  assert.equal((await pending).status,503)
  assert.deepEqual(await (await call()).json(),[key(body)])
  const lane=workers.at(-1)!
  // Deliver an envelope with the wrong count and subset digest before the real reply.
  lane.prependOnceListener('message',()=>lane.emit('message',[2,'hash',999,'wrong']))
  assert.equal((await call()).status,503)
  await writeFile(path,changed)
  assert.equal((await call()).status,409)
})

test('missing fourth worker rolls back every lane, even with fewer handles than workers',async t=>{
  const {dir,call,workers,stats,scans}=await setup(t,'4','3')
  const all=ordered.map(key)
  for(const raw of ordered) await writeFile(join(dir,key(raw)),raw)
  const fail=(worker:Worker)=>{if(workers.length===4) void worker.terminate()}
  process.on('worker',fail)
  try { assert.equal((await call()).status,503) } finally {process.off('worker',fail)}
  assert.equal(workers.length,4)
  assert(workers.every(w=>w.threadId===-1))
  assert.equal(stats().completed+stats().incomplete+stats().files+stats().bytes,0)
  assert.equal(stats().failures,1)
  assert.equal(stats().peakReserved,3)
  assert.deepEqual(scans[0].perLane,Array(4).fill({files:0,bytes:0}))
  const grant=reserveArchiveHandles(8192)
  try { assert.equal(grant.slots,8192) } finally {grant.release()}
  assert.deepEqual(await (await call()).json(),all)
  assert.equal(stats().poolRestarts,1)
  assert.equal(stats().completed,1)
  assert.equal(stats().files,16)
})

test('changing explicit width on one pinned root retires the whole old pool',async t=>{
  const {dir,workers}=await setup(t,'1')
  const root=pinRoot(dir)
  const pair=inventoryHost(root,{archiveLanes:2})
  const four=inventoryHost(root,{archiveLanes:4})
  try {
    for(const raw of ordered) await writeFile(join(dir,key(raw)),raw)
    for(const host of [pair,four,pair]) assert.deepEqual(await host.verify(),ordered.map(key))
    assert.equal(workers.length,8)
    assert(workers.slice(0,6).every(w=>w.threadId===-1))
    assert.equal(four.snapshot().perLane.length,4)
    assert.equal(pair.snapshot().poolRestarts,1)
  } finally {await pair.release();await four.release()}
  assert(workers.every(w=>w.threadId===-1))
})

test('active, queued and already aborted requests fail without lending their result to another call',async t=>{
  const {path,call,workers}=await setup(t)
  await writeFile(path,body)
  await call()
  const active=new AbortController(),queued=new AbortController()
  workers[0].once('message',()=>active.abort())
  const a=call('inventory',undefined,active.signal)
  const b=call('inventory',undefined,queued.signal)
  queued.abort()
  const c=call('inventory',undefined,queued.signal)
  for(const reply of await Promise.all([a,b,c])) assert.equal(reply.status,503)
  assert.deepEqual(await (await call()).json(),[key(body)])
})

test('a deadline includes FIFO wait and expired requests cannot return a stale inventory',async t=>{
  const {dir}=await setup(t)
  const host=inventoryHost(pinRoot(dir),{archiveLanes:2})
  t.mock.timers.enable({apis:['setTimeout']})
  try {
    const pending=host.verify()
    t.mock.timers.tick(25001)
    await assert.rejects(pending,/archive_timeout/)
    assert.equal(host.snapshot().timeouts,1)
  } finally { t.mock.timers.reset(); await host.release() }
})

test('idle workers release descriptors, sharing one retention ceiling with inline verification',async t=>{
  const {path,call,workers,dir}=await setup(t)
  await writeFile(path,body)
  assert.deepEqual(await (await call()).json(),[key(body)])
  const stop=new AbortController()
  try {
    await Promise.race([Promise.all(workers.map(w=>once(w,'exit'))),sleep(7000,undefined,{signal:stop.signal})])
  } finally {stop.abort()}
  assert(workers.every(w=>w.threadId===-1))
  await sleep(5)
  const prior=process.env.DOTDO_ARCHIVE_HANDLES
  process.env.DOTDO_ARCHIVE_HANDLES='1'
  try {
    const inline=new Inventory()
    await inline.verify(dir,[key(body)])
    const grant=reserveArchiveHandles(3)
    try { assert.equal(grant.slots,2) } finally {grant.release()}
    await inline.verify(dir,[])
  } finally {
    if(prior===undefined) delete process.env.DOTDO_ARCHIVE_HANDLES
    else process.env.DOTDO_ARCHIVE_HANDLES=prior
  }
  await writeFile(path,changed)
  assert.equal((await call()).status,409)
})

for(const lanes of [1,2,4] as const) {
  test('per-scan clocks, byte counts and two barriers per completed scan, lanes='+lanes,async t=>{
    const {path,dir,stats,scans,call,close}=await setup(t,String(lanes),'8')
    assert.deepEqual(await (await call()).json(),[])
    await writeFile(path,body)
    await writeFile(join(dir,key(other)),other)
    for(let i=0;i<2;i++) assert.deepEqual(await (await call()).json(),both)
    const s=stats()
    const bytes=Buffer.byteLength(body)+Buffer.byteLength(other)
    assert.equal(s.lanes,lanes)
    assert.equal(s.handles,8)
    assert.equal(s.completed,3)
    assert.equal(s.empty,1)
    assert.equal(s.attempts,3)
    assert.equal(s.files,4)
    assert.equal(s.bytes,bytes*2)
    assert.equal(s.hashBarriers,3)
    assert.equal(s.statBarriers,3)
    assert.equal(s.inlineCompleted,lanes===1?3:0)
    assert.equal(s.parallelCompleted,lanes===1?0:3)
    assert.equal(s.poolStarts,lanes===1?0:1)
    assert.equal(s.poolRestarts,0)
    assert.equal(s.peakReserved,lanes===1?2:8)
    assert.equal(s.peakQueue,1)
    assert.equal(s.incomplete+s.timeouts+s.cancelled+s.failures+s.rejected,0)
    assert.equal(s.totalMs,scans.reduce((n,d)=>n+d.elapsedMs,0))
    assert.equal(s.maxMs,Math.max(...scans.map(d=>d.elapsedMs)))
    assert(s.processCpuMicros>0 && s.peakRssBytes>0)
    assert.equal(s.perLane.length,lanes)
    for(const [i,d] of scans.entries()) {
      assert(d.ok && d.ordinal===i+1)
      assert.equal(d.endPerfMs-d.startPerfMs,d.elapsedMs)
      assert(Number.isSafeInteger(d.startUTC)&&Number.isSafeInteger(d.endUTC))
      assert.equal(d.files,i===0?0:2)
      assert.equal(d.bytes,i===0?0:bytes)
      const expected=Array.from({length:lanes},()=>({files:0,bytes:0}))
      if(i!==0) for(const value of [body,other]) {
        const part=expected[lanes===1?0:laneOf(key(value),lanes)]
        part.files++
        part.bytes+=Buffer.byteLength(value)
      }
      assert.deepEqual(d.perLane,expected)
    }
    s.perLane[0].files=999
    assert.notEqual(stats().perLane[0].files,999)
    await writeFile(path,changed)
    assert.equal((await call()).status,409)
    assert.equal(stats().failures,1)
    assert.equal(stats().completed,3)
    assert.equal(stats().bytes,2*bytes)
    assert(!scans.at(-1)!.ok)
    await close()
    assert.equal((await call()).status,503)
  })
}

test('closing a different root cannot kill the active pair, closing this root joins its workers',async t=>{
  const a=await setup(t),b=await setup(t)
  await a.call()
  await b.call()
  const live=b.workers.slice(-2)
  await a.close()
  assert(live.every(w=>w.threadId!==-1))
  await b.call()
  assert.equal(b.stats().poolStarts,1)
  assert.equal(b.stats().poolRestarts,0)
  const pending=b.call()
  await Promise.all([b.close(),b.close()])
  assert.equal((await pending).status,503)
  assert(live.every(w=>w.threadId===-1))
  assert.equal(b.stats().incomplete,0)
  assert.equal(b.stats().cancelled,1)
})

test('startup failure and repeated successful host shutdown both release worker leases',async t=>{
  for(const scenario of ['construct','ready','success']) {
    const a=await setup(t)
    await a.call()
    let disposed=0
    const processHost=startLocal(a.service,()=>{
      if(scenario==='construct') throw Error('construct')
      return {ready:scenario==='ready'?Promise.reject(Error('ready')):Promise.resolve('test'),
        dispose:async()=>{disposed++}}
    })
    if(scenario==='success') {
      const host=await processHost
      assert.deepEqual(host.archiveStats(),a.stats())
      await Promise.all([host.close(),host.close()])
    } else await assert.rejects(processHost,new RegExp(scenario))
    assert(a.workers.every(w=>w.threadId===-1))
    assert.equal(disposed,scenario==='construct'?0:1)
    assert.equal((await a.call()).status,503)
  }
})

test('inline retained descriptors reduce the shared grant for other live directories',async t=>{
  const a=await setup(t,'1','4'),b=await setup(t,'2','4')
  await writeFile(a.path,body)
  await a.call()
  await b.call()
  assert.equal(a.stats().peakReserved,1)
  assert.equal(b.stats().peakReserved,3)
  await Promise.all([a.close(),b.close()])
  const grant=reserveArchiveHandles(4)
  try {assert.equal(grant.slots,4)} finally {grant.release()}
})

test('transient filesystem exhaustion is distinguishable from budget and corruption',()=>{
  for(const code of ['EMFILE','ENFILE','EAGAIN','ENOMEM','ENOSPC','EBUSY','EIO'])
    assert.equal(archiveError(Object.assign(Error('unavailable'),{code})),'archive_unavailable')
  assert.equal(archiveError(Error('archive_budget')),'archive_budget')
  assert.equal(archiveError(Error('changed')),'corrupt')
})
