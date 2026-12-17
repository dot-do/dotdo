import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Miniflare} from 'miniflare'
import {createDurableProvider} from 'ai-database/durable'
import {verifyVersion, type Head} from 'digital-objects/durable-contract'
import {connect, type Input} from '../src/client.ts'
import {writer, type Space} from '../src/definition.ts'
import {start, posters} from './start.ts'

const type = 'Print'
const scope:Space = {...posters,owners:['east','west'],order:'vector'}
const owner = writer(scope,type,'first')
let neighbour = 'other'
while (writer(scope,type,neighbour)===owner) neighbour+='x'
const second = writer(scope,type,neighbour)
const link = {verb:'about',ref:'https://schema.org.ai/Dataset',deleted:0 as const}
const checkout:Input = {type,id:'first',act:'checkout',step:0,key:'buyer-a',event:'reserve',reserve:{order:'A'}}
const create = (id:string):Input => ({
  type,id,act:'seed'+id,key:'create'+id,step:0,event:'create',rels:[link],
  data:'{ "remaining":2, "next":41, "wide":18446744073709551615 }',
})
const byOwner = (heads:Head[])=>heads.find(h=>h.owner===owner)!

test('restore after a lost fence reply, restart, staging and interrupted publication', async t=>{
  const dir = await mkdtemp(join(tmpdir(),'dotdo-recovery-'))
  let dev = await start(dir,[scope])
  t.after(async()=>{ await dev.close(); await rm(dir,{recursive:true,force:true}) })
  let c = connect(dev.url,dev.token)
  const reopen = async()=>{
    await dev.close()
    dev = await start(dir,[scope])
    c = connect(dev.url,dev.token)
  }
  const current = ()=>c.owner(scope,owner)
  const incoming = async (commit?:string)=> (await c.query([scope],{kind:'incoming',target:link.ref},
    commit ? {asOf:[commit]} : {})).rows.map(row=>row.id).sort()
  await current().mutate(create('first'))
  await c.owner(scope,second).mutate(create(neighbour))
  const priorSale = await current().mutate(checkout)
  const source = await c.sync(scope)
  const deletion:Input = {type,id:'first',act:'delete',key:'delete',step:0,event:'delete',deleted:1}
  await current().mutate(deletion)
  const before = await c.sync(scope)
  const expected = byOwner(before.heads)
  const request = {owner,commit:source.commit,expected}
  assert.deepEqual(await incoming(),[neighbour])
  await assert.rejects(connect(dev.url,dev.read).restore(scope,request),/forbidden/)
  await assert.rejects(c.restore(scope,{...request,expected:byOwner(source.heads)}),/unaudited_head/)
  await assert.rejects(c.restore(scope,{...request,expected:{...expected,tenant:'other'}}),/invalid_recovery_cut/)
  await assert.rejects(c.restore(scope,{...request,commit:'0'.repeat(64)}),/unknown commit/)
  await c.setReadPin(scope,'point',source.commit,null)
  await assert.rejects(c.restore(scope,request),/rollback_active/)
  await c.setReadPin(scope,'point',null,source.commit)
  for (const stopAfter of ['lost_fence','fenced','staged','published'] as const) {
    await assert.rejects(c.restore(scope,{...request,stopAfter}),new RegExp('injected_'+stopAfter))
    await reopen()
    await assert.rejects(current().mutate(checkout,2),/restore_in_progress/)
    await assert.rejects(current().get(type,'first'),/restore_in_progress/)
    await assert.rejects(c.sync(scope),/restore_in_progress/)
    await assert.rejects(incoming(),/restore_in_progress/)
    await assert.rejects(c.restore(scope,{...request,commit:before.commit}),/restore_in_progress/)
    await assert.rejects(c.setReadPin(scope,'where',source.commit,null),/restore_in_progress/)
    if (stopAfter==='published') {
      // A commit hash visible to an operator is not a completed recovery.
      const entries=await c.inventory(scope) as {restore:{result:{commit:string}}}[]
      const pending=entries[0].restore.result.commit
      const reader=connect(dev.url,dev.read)
      await assert.rejects(reader.query([scope],{kind:'point',id:'first'},{asOf:[pending]}),/restore_in_progress/)
    }
    assert.deepEqual(await incoming(before.commit),[neighbour])
    assert.deepEqual(await incoming(source.commit),['first',neighbour].sort())
  }
  const restored = await c.restore(scope,request)
  assert.deepEqual(await c.restore(scope,request),restored)
  const cut = byOwner(restored.heads)
  assert.equal(cut.gen,expected.gen+1)
  assert.equal(cut.epoch,expected.epoch+1)
  assert.notEqual(cut.obj,expected.obj)
  assert.equal(cut.seq,priorSale.seq)
  assert.deepEqual(restored.heads.find(h=>h.owner===second),before.heads.find(h=>h.owner===second))
  assert.deepEqual(await incoming(),['first',neighbour].sort())
  assert.deepEqual(await incoming(before.commit),[neighbour])
  const rows = await current().history()
  rows.forEach(verifyVersion)
  assert.equal(rows.length,2)
  assert.equal(rows[1].prev,rows[0].digest)
  assert.match(rows[1].data,/18446744073709551615/)
  assert.equal((await current().status()).pending,0)
  await assert.rejects(current().mutate(checkout),/stale_generation/)
  await assert.rejects(current().mutate(deletion,1),/stale_generation/)
  await assert.rejects(current().mutate({...deletion,expectedHead:expected},2),/head_conflict/)
  await assert.rejects(current().mutate(checkout,2),/order_conflict/)
  await assert.rejects(c.query([scope],{kind:'point',id:'first'},{atLeast:[priorSale]}),
    /required source position not covered/)
  const inventory = await c.inventory(scope) as {route:Head,retired:{audited:Head,archive:string}[]}[]
  const record = inventory.find(x=>x.route.owner===owner)!
  assert.equal(record.retired.length,1)
  assert.deepEqual(record.retired[0].audited,expected)
  assert.match(record.retired[0].archive,/^[a-f0-9]{64}$/)
  const route=(type:string,id:string)=>writer(scope,type,id)
  const purchase={act:'new',key:'buyer-b',step:0,order:'B'}
  await assert.rejects(createDurableProvider({client:c,scope,route}).reserve(type,'first',purchase),/stale_generation/)
  const generations=Object.fromEntries(restored.heads.map(h=>[h.owner,h.gen]))
  let lose=true
  const client=connect(dev.url,dev.token,async (...args)=>{
    const res=await fetch(...args)
    if (lose && res.ok) {
      lose=false
      await res.arrayBuffer()
      throw Error('lost_response')
    }
    return res
  })
  const provider=createDurableProvider({client,scope,route,generations})
  await assert.rejects(provider.reserve(type,'first',purchase),/lost_response/)
  generations[owner]++
  const next=await provider.reserve(type,'first',purchase)
  assert.equal(next.gen,2)
  assert.deepEqual(await current().mutate({...checkout,act:'new',key:'buyer-b',reserve:{order:'B'}},2),next)
  assert.deepEqual(next.result,{order:'B',print:42})
  await c.sync(scope)
  // The original deletion and pre-sale state remain readable. Rewinding
  // through the second sale would expose print 42 a second time.
  await assert.rejects(c.restore(scope,{owner,commit:before.commit,expected:next}),/reservation_requires_reconciliation/)
  await assert.rejects(c.restore(scope,{owner,commit:source.commit,expected:next}),/reservation_requires_reconciliation/)
  assert.deepEqual((await current().status()).committed,byOwner((await c.sync(scope)).heads))
  await assert.rejects(current().mutate({...checkout,act:'again',key:'c',reserve:{order:'C'}},2),/sold_out/)
  const deletedAgain=await current().mutate({...deletion,act:'delete-again',key:'delete-again'},2)
  const deletedCut=await c.sync(scope)
  const third = await c.restore(scope,{owner,commit:deletedCut.commit,expected:deletedAgain})
  assert.equal(byOwner(third.heads).gen,3)
  await assert.rejects(provider.reserve(type,'first',purchase),/stale_generation/)
  assert.equal((await current().get(type,'first'))?.deleted,1)
  assert.deepEqual(await incoming(),[neighbour])
  await assert.rejects(c.restore(scope,request),/fenced/)
  assert.deepEqual(await incoming(restored.commit),['first',neighbour].sort())
})

test('an unaudited suffix cannot be discarded, restoring an empty pin retires all live data', async t=>{
  const dir = await mkdtemp(join(tmpdir(),'dotdo-empty-restore-'))
  const dev = await start(dir)
  t.after(async()=>{ await dev.close(); await rm(dir,{recursive:true,force:true}) })
  const c = connect(dev.url,dev.token)
  const owner = posters.owners[0]
  const current = c.owner(posters,owner)
  const empty = await c.sync(posters)
  const expected = await current.mutate(create('first'))
  const request = {owner,expected,commit:empty.commit}
  await assert.rejects(c.restore(posters,request),/unaudited_head/)
  const live = await c.sync(posters)
  const restored = await c.restore(posters,request)
  assert.equal(restored.heads[0].seq,'0')
  assert.equal(restored.heads[0].gen,2)
  assert.equal(await current.get(type,'first'),null)
  assert.equal((await c.query([posters],{kind:'incoming',target:link.ref})).rows.length,0)
  assert.equal((await c.query([posters],{kind:'incoming',target:link.ref},{asOf:[live.commit]})).rows.length,1)
  await current.mutate({...create('first'),expectedHead:restored.heads[0]})
  assert.equal((await c.sync(posters)).heads[0].seq,'1')
})

test('only one recovery acquires a scope and corrupted recovery bytes cannot reopen it', async t=>{
  const dir = await mkdtemp(join(tmpdir(),'dotdo-recovery-content-'))
  let dev = await start(dir)
  t.after(async()=>{ await dev.close(); await rm(dir,{recursive:true,force:true}) })
  let client = connect(dev.url,dev.token)
  const owner = posters.owners[0]
  const seed = await client.owner(posters,owner).mutate(create('first'))
  const first = await client.sync(posters)
  // Race two independently eligible cuts. A pre-sale cut is ineligible
  // regardless of which intent reaches the registry first.
  const expected = await client.owner(posters,owner).mutate({type,id:'first',act:'edit',step:0,key:'edit',
    event:'update',content:'second eligible cut'})
  const second = await client.sync(posters)
  const requests = [first,second].map(pin=>({owner,expected,commit:pin.commit}))
  const results = await Promise.allSettled(requests.map(r=>client.restore(posters,{...r,stopAfter:'fenced'})))
  const winners = results.flatMap((r,i)=>r.status==='rejected' && /injected_fenced/.test(r.reason) ? [i] : [])
  assert.equal(winners.length,1)
  const loser = results[1-winners[0]]
  assert.equal(loser.status,'rejected')
  assert.match(String(loser.reason),/restore_in_progress|fenced/)
  const winner = requests[winners[0]]
  // Open a separate workerd process only after the app releases its R2 files.
  async function replace(replacement:string) {
    await dev.close()
    const mf = new Miniflare({
      host:'127.0.0.1',port:0,cf:false,modules:true,compatibilityDate:'2026-07-14',
      script:'export default {}',r2Buckets:['INDEX'],r2Persist:join(dir,'r2'),
    })
    try {
      const bucket = await mf.getR2Bucket('INDEX')
      const files = await bucket.list({prefix:'recovery/'})
      assert.equal(files.objects.length,1)
      const key = files.objects[0].key
      const original = await (await bucket.get(key))!.text()
      await bucket.put(key,replacement)
      return original
    } finally {
      await mf.dispose()
      dev = await start(dir)
      client = connect(dev.url,dev.token)
    }
  }
  const archive = await replace('[]')
  assert.equal(JSON.parse(archive)[0].digest,seed.digest)
  await assert.rejects(client.restore(posters,winner),/changed metadata/)
  await assert.rejects(client.owner(posters,owner).mutate(checkout,2),/restore_in_progress/)
  assert.equal(await replace(archive),'[]')
  await assert.rejects(client.restore(posters,{...winner,stopAfter:'published'}),/injected_published/)
  assert.equal(await replace('[]'),archive)
  await assert.rejects(client.restore(posters,winner),/changed metadata/)
  await assert.rejects(client.owner(posters,owner).get(type,'first'),/restore_in_progress/)
  assert.equal(await replace(archive),'[]')
  const result = await client.restore(posters,winner)
  assert.equal(result.heads[0].gen,2)
  assert.equal(result.heads[0].seq,winners[0]===0 ? '1':'2')
})
