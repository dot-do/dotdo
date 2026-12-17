import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect } from '../src/client.ts'
import { start } from './start.ts'

export const scope = {tenant:'shop',env:'dev',ns:'prints.example/gallery',branch:'main',variant:'control'}
const edition = {type:'Edition',id:'last-ferry'}
const sale = {...edition,act:'checkout',step:1,event:'reserve',key:'web-8',reserve:{order:'order:web-8'}}
const door = {...sale,act:'ticket',key:'door-40',reserve:{order:'order:door-40'}}
test('last print survives a lost response, workerd restart, racing buyer and rollback', async t => {
  const dir = await mkdtemp(join(tmpdir(),'dotdo-sale-'))
  let worker = await start(dir)
  t.after(async () => { await worker.close(); await rm(dir,{recursive:true,force:true}) })
  const owner = (drop = false) => connect(worker.url,worker.token,async (...args) => {
    const response = await fetch(...args)
    if (drop && response.ok) {
      await response.arrayBuffer()
      throw Error('lost_response')
    }
    return response
  }).owner(scope,'posters')
  await owner().mutate({...edition,act:'init',step:0,event:'create',key:'init',
    expected:'0',data:'{"remaining":1,"next":40}'})
  await assert.rejects(owner(true).mutate(sale), /lost_response/)
  await worker.close()
  worker = await start(dir)
  const reopened = owner()
  const [retry, other] = await Promise.allSettled([reopened.mutate(sale),reopened.mutate(door)])
  assert.equal(retry.status, 'fulfilled', retry.status === 'rejected' ? String(retry.reason) : undefined)
  assert.deepEqual(retry.value.result, {order:'order:web-8',print:40})
  assert.equal(other.status,'rejected')
  assert.match(String(other.reason),/sold_out/)
  assert.deepEqual(await reopened.mutate(sale),retry.value)
  await assert.rejects(reopened.mutate({...sale,reserve:door.reserve}),/idempotency_conflict/)
  await assert.rejects(reopened.mutate({...edition,event:'update',act:'rewind',key:'rewind',step:0,
    data:'{"remaining":1,"next":40}'}),/reservation_conflict/)
  await assert.rejects(reopened.mutate({...edition,event:'test-abort',act:'rollback',key:'rollback',step:0,
    data:'{"remaining":9,"next":41}',rels:[{verb:'fault',ref:'https://schema.org.ai/Dataset',deleted:0}]}),/injected_rollback/)
  const rows = await reopened.history()
  assert.equal(rows.length,2)
  assert.equal(rows[1].digest,retry.value.digest)
  assert.equal(JSON.parse(rows[1].data).remaining,0)
  assert.deepEqual(await reopened.links(edition.type,edition.id),[{verb:'reservedBy',ref:'order:web-8',deleted:0}])
  const before = await reopened.status()
  assert.equal(before.receipts,2) // setup and one sale
  assert.equal(before.pending,2)
  await assert.rejects(reopened.mutate({...edition,id:'rollback',act:'fail',step:0,key:'revert',event:'test-abort',
    data:'{"x":1}',rels:[{verb:'about',ref:'https://schema.org.ai/Dataset',deleted:0}]}),/injected_rollback/)
  assert.equal(await reopened.get(edition.type,'rollback'),null)
  assert.deepEqual(await reopened.links(edition.type,'rollback'),[])
  assert.deepEqual(await reopened.history(),rows)
  assert.deepEqual(await reopened.status(),before)
})

test('only a test operator can restart the owner between commit and reply retry',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dotdo-disposable-'))
  const dev=await start(dir)
  t.after(async()=>{await dev.close();await rm(dir,{recursive:true,force:true})})
  const client=connect(dev.url,dev.token)
  const owner=client.owner(scope,'posters')
  const restart=(token:string)=>fetch(new URL('/v1/test-restart',dev.url),{
    method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},
    body:JSON.stringify({scope,owner:'posters'})})
  await owner.mutate({...edition,act:'seed',step:0,key:'seed',event:'create',data:'{"remaining":1,"next":40}'})
  const expected=await owner.mutate(sale)
  const before=await client.telemetry(scope,'posters')
  const denied=await restart(dev.read)
  assert.equal(denied.status,403)
  const response=await restart(dev.admin)
  assert.equal(response.status,200)
  const proof=await response.json() as {previous:string,current:string,committed:{digest:string},receipts:number}
  assert.equal(proof.previous,before.sql.instance)
  assert.notEqual(proof.previous,proof.current)
  assert.equal(proof.committed.digest,expected.digest)
  assert.equal(proof.receipts,2)
  assert.deepEqual(await owner.mutate(sale),expected)
  await assert.rejects(owner.mutate(door),/sold_out/)
})
