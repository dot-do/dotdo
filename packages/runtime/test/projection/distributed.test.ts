import {strict as assert} from 'node:assert'
import {test} from 'node:test'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {build} from 'esbuild'
import {Miniflare} from 'miniflare'
import type {Head,Version} from 'digital-objects/durable-contract'
import {Projection,type Pin,type ProjectionMeter,type ProjectorCount,type PublishOptions} from '../../src/projection/index.ts'
import {shard} from '../../src/projection/model.ts'
import {dataset,link,next,repo,scope,source} from './fixtures.ts'

// Exercise actual private Worker RPC, including cold objects, R2 checksums,
// and loss of replies after immutable uploads. Fault hooks live only here.
const worker = `
import {canonical,sha256} from 'digital-objects/durable-contract'
import {Projection} from '../../src/projection/index.ts'
import {Projector,projectors} from '../../src/projection/distributed.ts'
export {Projector}
export default {
  async fetch(request:Request, env:{INDEX:R2Bucket,PROJECTORS:DurableObjectNamespace<Projector>}) {
    const {count,scope,heads,rows,options,fault,buckets,overlap} = await request.json()
    const pool = projectors(env.PROJECTORS,count)
    const run = pool.run
    pool.run = async job => {
      const product = await run(job)
      if (fault && job.lane===0) {
        if (fault==='race') await new Projection(env.INDEX,{buckets}).publish(scope,heads,rows,{reverse:false})
        if (fault==='lost') throw Error('lost projection reply')
        if (fault==='checksum') product.docs[0].size++
        if (fault==='job') product.job = '0'.repeat(64)
        if (fault==='coverage') product.shards.pop()
        if (fault==='part') product.docs.length=0
        if (fault==='etag') product.docs[0].etag = 'wrong'
        // A fresh envelope checksum must not be enough to change coverage,
        // job identity, presence of changed records or the R2 object version.
        if (fault!=='checksum') {
          const {meter,digest,...descriptor}=product
          product.digest = sha256(canonical(descriptor))
        }
      }
      return product
    }
    let meter
    const index = new Projection(env.INDEX,{buckets,overlap,projectors:pool,onProjection:(value)=>meter=value})
    try {
      const pin = await index.publish(scope,heads,rows,options)
      return Response.json({pin,meter})
    } catch (e) { return Response.json({error:e.message,meter}) }
  }
}
`

async function instance(dir:string,overlap=false,buckets=16) {
  const bundle = await build({stdin:{contents:worker,resolveDir:import.meta.dirname,loader:'ts'},bundle:true,
    external:['cloudflare:*','node:*'],write:false,format:'esm',platform:'neutral',conditions:['browser'],mainFields:['module','main']})
  const mf = new Miniflare({script:bundle.outputFiles[0].text,modules:true,host:'127.0.0.1',port:0,cf:false,
    compatibilityDate:'2026-07-14',compatibilityFlags:['nodejs_compat'],r2Buckets:['INDEX','CONTROL'],r2Persist:dir,
    durableObjects:{PROJECTORS:{className:'Projector',useSQLite:true}}})
  const remote = async (count:ProjectorCount,heads:Head[],rows:Version[],options:PublishOptions={},fault?:string) => {
    const response = await mf.dispatchFetch('http://local/',{method:'POST',body:JSON.stringify({count,scope,heads,rows,options,fault,buckets,overlap})})
    assert.equal(response.status,200)
    return await response.json() as {pin?:Pin,error?:string,meter:ProjectionMeter}
  }
  try {
    return {close:()=>mf.dispose(),remote,read:new Projection(await mf.getR2Bucket('INDEX')),
      control:new Projection(await mf.getR2Bucket('CONTROL'),{buckets})}
  } catch(e) { await mf.dispose(); throw e }
}

function checkMeter(m:ProjectionMeter, count:number, offered:number, accepted:number) {
  assert.equal(m.source.offered,offered)
  assert.equal(m.source.accepted,accepted)
  assert.ok(m.source.reads>0 && m.source.reads<=m.coordinator.reads)
  assert.equal(m.dispatches,count)
  assert.equal(m.partitions.length,count)
  assert.equal(new Set(m.partitions.map(p=>p.worker)).size,count)
  assert.equal(m.partitions.reduce((n,p)=>n+p.changes,0),accepted)
  assert.ok(m.partitions.every(p=>p.requestBytes>0 && p.replyBytes>0))
  assert.ok(m.coordinator.putAttempts>0 && m.coordinator.putBytes>0)
  assert.ok(m.headCommitted && m.complete)
}

test('1, 4 and 16 private projectors produce the same audited flat root as a local writer through restart and compaction',async t=>{
  const dir = await mkdtemp(join(tmpdir(),'projector-'))
  let app = await instance(dir)
  t.after(async ()=>{await app.close(); await rm(dir,{recursive:true,force:true})})
  const rows = Array.from({length:100},(_,i)=>next(source('user-'+i),{rels:[link(dataset)]}))
  const idle = source('idle')
  const heads:Head[] = [...rows,idle]
  const incoming = {kind:'incoming' as const,target:dataset,verb:'uses'}
  assert.equal(new Set(rows.map(r=>shard(r.id,16))).size,16)
  const missing = await app.remote(1,heads,rows.slice(1))
  assert.match(missing.error!,/missing source intervals/)
  assert.equal(missing.meter.dispatches,0)
  const input = [...rows.toReversed(),rows[0]]
  const initial = await app.remote(1,heads,input)
  assert.equal(initial.error,undefined)
  checkMeter(initial.meter,1,101,100)
  assert.equal(initial.meter.partitions[0].putAttempts,32)
  assert.deepEqual(initial.pin,await app.control.publish(scope,heads,input))
  assert.equal((await app.read.query([scope],incoming)).rows.length,100)

  const remove = next(rows[0],{event:'delete',deleted:1,rels:[link(dataset,1)]})
  const move = next(rows[1],{event:'edit',data:'{"price":2}',rels:[link(dataset,1),link(repo)]})
  const changes = [remove,move]
  heads.splice(0,2,...changes)
  const second = await app.remote(4,heads,changes,{reverse:false})
  assert.equal(second.error,undefined)
  checkMeter(second.meter,4,2,2)
  assert.deepEqual(second.pin,await app.control.publish(scope,heads,changes,{reverse:false}))
  const tail = await app.read.query([scope],incoming,{atLeast:changes})
  assert.equal(tail.rows.length,98)
  assert.ok(tail.stats.pendingFiles>0)
  assert.deepEqual(tail.rows,(await app.control.query([scope],incoming)).rows)
  const current = await app.read.query([scope],{kind:'outgoing',id:move.id})
  assert.deepEqual(current.rows.map(r=>'ref' in r && r.ref),[repo])

  const hot = rows.find(row=>shard(row.id,16)===0 && !changes.some(r=>r.id===row.id))!
  const update = next(hot,{event:'edit',data:'{"price":2}'})
  heads[rows.indexOf(hot)] = update
  for (const [fault,reason] of [
    ['lost',/lost projection reply/], ['checksum',/descriptor/], ['job',/descriptor/],
    ['coverage',/descriptor/], ['part',/incomplete projection compaction/], ['etag',/missing projection upload/],
  ] as const) {
    const failure = await app.remote(4,heads,[update],{compact:true},fault)
    assert.match(failure.error!,reason)
    assert.equal(failure.meter.headCommitted,false)
    assert.deepEqual(await app.read.pin(scope),second.pin)
  }
  const interrupted = await app.remote(16,heads,[update],{compact:true,failBeforeHead:true})
  assert.match(interrupted.error!,/injected failure before publication/)
  assert.equal(interrupted.meter.partitions.length,16)
  await app.close()
  app = await instance(dir)
  assert.deepEqual(await app.read.pin(scope),second.pin)
  await assert.rejects(app.read.query([scope],incoming,{atLeast:[update]}),/not covered/)
  const compacted = await app.remote(16,heads,[update],{compact:true})
  assert.equal(compacted.error,undefined)
  checkMeter(compacted.meter,16,1,1)
  assert.ok(compacted.meter.partitions.every(p=>p.reads>0 && p.putAttempts===2))
  assert.deepEqual(compacted.pin,await app.control.publish(scope,heads,[update],{compact:true}))
  const exact = await app.read.query([scope],incoming,{atLeast:[hot,update]})
  assert.equal(exact.stats.pendingFiles,0)
  assert.deepEqual(exact.rows,tail.rows)
  assert.equal((await app.read.query([scope],incoming,{asOf:[initial.pin!.commit]})).rows.length,100)
  const predicate = await app.read.query([scope],{kind:'where',where:{price:2}})
  assert.deepEqual(predicate.rows.map(r=>r.id).sort(),[move.id,hot.id].sort())
  assert.equal((await app.read.query([scope],{kind:'point',id:remove.id})).rows.length,0)
  const replay = await app.remote(16,heads,[update])
  assert.deepEqual(replay.pin,compacted.pin)
  assert.equal(replay.meter.dispatches,0)
})

test('one ordered writer stripes across workers without relaxing ownership, CAS or generation checks',async t=>{
  const dir = await mkdtemp(join(tmpdir(),'projector-'))
  const app = await instance(dir)
  t.after(async ()=>{await app.close(); await rm(dir,{recursive:true,force:true})})
  const idle = source('idle')
  const hot:Version[] = []
  let prior = source('ordered')
  for (let i=0;i<100;i++) {
    const row = next(prior,{id:i<20?'id-'+i:'id-0',data:JSON.stringify({revision:i}),rels:[link(dataset)]})
    hot.push(row)
    prior = row
  }
  const first = await app.remote(4,[prior,idle],hot.toReversed())
  assert.equal(first.error,undefined)
  checkMeter(first.meter,4,100,100)
  assert.deepEqual(first.pin,await app.control.publish(scope,[prior,idle],hot))
  assert.ok(first.meter.partitions.every(p=>p.changes>0))
  assert.ok(first.meter.partitions.some(p=>p.changes>=81))
  const point = await app.read.query([scope],{kind:'point',id:'id-0'})
  assert.equal(point.rows.length,1)
  assert.equal(point.rows[0].seq,'100')
  const conflict = next(idle,{id:'id-0'})
  assert.match((await app.remote(4,[prior,conflict],[conflict])).error!,/conflicting record owner/)
  const invalidDelete = next(prior,{id:'id-0',deleted:1})
  assert.match((await app.remote(4,[invalidDelete,idle],[invalidDelete])).error!,/delete left live edges/)
  assert.deepEqual(await app.read.pin(scope),first.pin)

  // A valid competing publisher wins after work starts and before the barrier.
  const change = next(prior,{id:'id-0',deleted:1,rels:[link(dataset,1)]})
  const race = await app.remote(4,[change,idle],[change],{compact:true},'race')
  assert.match(race.error!,/concurrent publication/)
  assert.equal(race.meter.headCommitted,false)
  const won = await app.control.publish(scope,[change,idle],[change],{reverse:false})
  assert.deepEqual(await app.read.pin(scope),won)
  const generation = next(source('ordered',scope,2),{id:'id-1'})
  const reset = await app.remote(4,[generation,idle],[generation])
  assert.equal(reset.error,undefined)
  assert.deepEqual(reset.pin,await app.control.publish(scope,[generation,idle],[generation]))
  const incoming = {kind:'incoming' as const,target:dataset}
  assert.equal((await app.read.query([scope],incoming)).rows.length,0)
  assert.equal((await app.read.query([scope],incoming,{asOf:[won.commit]})).rows.length,19)
  assert.equal((await app.read.query([scope],{kind:'where',where:{}})).rows.length,1)
  await assert.rejects(app.read.query([scope],incoming,{atLeast:[change]}),/not covered/)
  const stale = await app.remote(4,[change,idle],[change])
  assert.match(stale.error!,/route regression/)
  assert.equal(stale.meter.dispatches,0)
})

test('overlap preserves untouched keys, exact prefixes and historical pins across the real DO barrier',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'overlap-'))
  const app=await instance(dir,true,1)
  t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true})})
  const untouched=next(source('ordered'),{id:'keep',rels:[link(dataset)]})
  const first=next(untouched,{id:'edit',rels:[link(repo)]})
  const initial=await app.remote(1,[first],[untouched,first])
  assert.equal(initial.error,undefined)
  assert.deepEqual(initial.pin,await app.control.publish(scope,[first],[untouched,first]))
  let previous=first
  // Five additional deltas trigger the automatic fold. One unrelated
  // document and relationship must survive even when id pruning is possible.
  for (let i=0;i<5;i++) {
    const row=next(previous,{id:'edit',data:JSON.stringify({price:i}),rels:[link(repo)]})
    const opts={reverse:i===4}
    const written=await app.remote(1,[row],[row],opts)
    assert.equal(written.error,undefined)
    checkMeter(written.meter,1,1,1)
    assert.deepEqual(written.pin,await app.control.publish(scope,[row],[row],opts))
    previous=row
  }
  const target={kind:'incoming' as const,target:dataset}
  assert.deepEqual((await app.read.query([scope],target,{atLeast:[untouched]})).rows.map(r=>r.id),['keep'])
  assert.deepEqual((await app.read.query([scope],{kind:'where',where:{}})).rows.map(r=>r.id),['edit','keep'])
  const broken=next(previous,{id:'edit',deleted:1})
  const invalid=await app.remote(1,[broken],[broken],{compact:true})
  assert.match(invalid.error!,/delete left live edges/)
  assert.equal(invalid.meter.headCommitted,false)
  const last=next(previous,{id:'edit',deleted:1,rels:[link(repo,1)]})
  const status=await app.remote(1,[last],[last],{compact:true},'etag')
  assert.match(status.error!,/missing projection upload/)
  assert.equal(status.meter.headCommitted,false)
  await assert.rejects(app.read.query([scope],target,{atLeast:[last]}),/not covered/)
  const race=await app.remote(1,[last],[last],{compact:true},'race')
  assert.match(race.error!,/concurrent publication/)
  assert.equal(race.meter.headCommitted,false)
  const incoming={kind:'incoming' as const}
  assert.deepEqual((await app.read.query([scope],incoming,{atLeast:[last]})).rows.map(r=>r.id),['keep'])
  const repaired=await app.remote(1,[last],[last])
  assert.equal(repaired.error,undefined)
  assert.equal((await app.read.query([scope],incoming)).stats.pendingFiles,0)
  assert.equal((await app.read.query([scope],incoming,{asOf:[initial.pin!.commit]})).rows.length,2)
})
