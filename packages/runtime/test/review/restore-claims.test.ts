import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {connect} from '../../src/client.ts'
import {posters,start} from '../start.ts'

const edition={type:'Edition',id:'first',step:0}
const command=(key:string,data:string)=>({...edition,act:key,key,event:'edit',data})
const order=(key:string)=>({...edition,act:key,key,event:'reserve',reserve:{order:key}})
const [owner]=posters.owners

for (const [reason,reset] of [
  ['intermediate counter rewind','{"remaining":2,"next":40}'],
  ['duplicate counter keys','{"remaining":2,"next":41,"next":41}'],
  ['missing counter','{"remaining":2}'],
] as const) test('restore refuses a legacy '+reason+' before creating a recovery intent',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dotdo-legacy-claims-'))
  let dev=await start(dir)
  t.after(async()=>{try {await dev.close()} finally {await rm(dir,{recursive:true,force:true})}})
  const app=()=>connect(dev.url,dev.token)
  const current=()=>app().owner(posters,owner)
  await current().mutate(command('seed','{"remaining":3,"next":40}'))
  const sold=await current().mutate(order('A'))
  assert.deepEqual(sold.result,{order:'A',print:40})
  const safe=await app().sync(posters)

  // Reproduce the old writer's lack of a high-water mark. Modify only
  // the derived table in a stopped disposable DO. All history, receipts,
  // delivery and externally recorded digests still go through the gateway.
  const path=join(dir,'do','-Owner',sold.obj+'.sqlite')
  const legacy=async(sql:string)=>{
    await dev.close()
    const db=new DatabaseSync(path)
    try {db.exec(sql)} finally {db.close()}
    dev=await start(dir)
  }
  await legacy('DELETE FROM owner_print_floors')
  await current().mutate(command('legacy',reset))
  await current().mutate(command('corrected','{"remaining":2,"next":41}'))
  await legacy('DELETE FROM owner_claim_migration')
  // The upgraded owner rebuilds its floor from the sale and can still write.
  const corrected=await current().mutate(command('upgrade','{"remaining":2,"next":41}'))
  const pin=await app().sync(posters)
  const expected=pin.heads[0]
  assert.equal(corrected.digest,expected.digest)
  const bad={owner,expected,commit:pin.commit}
  for(let i=0;i<2;i++){
    await assert.rejects(app().restore(posters,bad),/reservation_requires_reconciliation/)
    const [record]=await app().inventory(posters) as {active:boolean,restore?:unknown,retired:unknown[]}[]
    assert(record.active && !record.restore && record.retired.length===0)
    assert.deepEqual((await current().status()).committed,expected)
  }
  const stillWritable=await current().mutate({...command('after','{"remaining":2,"next":41}'),expectedHead:expected})
  assert.equal(stillWritable.obj,sold.obj)
  assert.equal(stillWritable.gen,sold.gen)

  // A clean historical prefix preserving the only sale remains eligible.
  // Discarding the bad suffix must complete across an interrupted fence.
  const request={owner,expected:(await app().sync(posters)).heads[0],commit:safe.commit}
  await assert.rejects(app().restore(posters,{...request,stopAfter:'lost_fence'}),/injected_lost_fence/)
  await dev.close()
  dev=await start(dir)
  const restored=await app().restore(posters,request)
  const {gen}=restored.heads[0]
  assert.equal(gen,sold.gen+1)
  await assert.rejects(current().mutate(order('A'),gen),/order_conflict/)
  assert.deepEqual((await current().mutate(order('B'),gen)).result,{order:'B',print:41})
})

test('a single large reservation import can be compared and restored without duplicating its data per link',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dotdo-wide-claims-'))
  const dev=await start(dir)
  t.after(async()=>{try {await dev.close()} finally {await rm(dir,{recursive:true,force:true})}})
  const app=connect(dev.url,dev.token)
  const current=app.owner(posters,owner)
  const rels=Array.from({length:1600},(_,i)=>({verb:'reservedBy',ref:'sale-'+i,deleted:0 as const}))
  const data=JSON.stringify({remaining:1,next:rels.length,note:'x'.repeat(350<<10)})
  const input={...command('import',data),rels}
  // This one legal request would exceed V8's string limit when expanded
  // by the old per-link representation. Never construct that expansion.
  assert(Buffer.byteLength(JSON.stringify(input))<480<<10)
  assert(data.length*rels.length>512<<20)
  const before=await app.sync(posters)
  await current.mutate(input)
  const pin=await app.sync(posters)
  const expected=pin.heads[0]
  await assert.rejects(app.restore(posters,{owner,expected,commit:before.commit}),
    /reservation_requires_reconciliation/)
  const restored=await app.restore(posters,{owner,expected,commit:pin.commit})
  const gen=restored.heads[0].gen
  assert.equal(gen,expected.gen+1)
  assert.equal((await current.get(edition.type,edition.id))?.data,data)
  assert.deepEqual((await current.history())[0].rels,rels)
  await assert.rejects(current.mutate(order(rels.at(-1)!.ref),gen),/order_conflict/)
  assert.deepEqual((await current.mutate(order('new'),gen)).result,{order:'new',print:rels.length})
})
