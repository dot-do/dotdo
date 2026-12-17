import {test, type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {cp, mkdtemp, rename, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DB} from 'ai-database'
import {createDurableProvider} from 'ai-database/durable'
import {connect} from '../../src/client.ts'
import {posters, start} from '../start.ts'

const edition = {type:'Edition', id:'last', step:0}
const sale = (order:string) => ({...edition, act:order, key:order, event:'reserve', reserve:{order}})
const point = {kind:'point' as const, id:edition.id, type:edition.type}

function balances(client:ReturnType<typeof connect>) {
  const provider=createDurableProvider({client,scope:posters,route:()=>posters.owners[0]})
  const {db}=DB({Edition:{remaining:'number',next:'number'}},{provider})
  return {db,provider}
}

async function setup(t:TestContext) {
  const dir = await mkdtemp(join(tmpdir(),'dotdo-fence-review-'))
  let dev = await start(dir)
  t.after(async()=>{
    try { await dev.close() }
    finally { await rm(dir,{recursive:true,force:true}) }
  })
  const app = () => connect(dev.url,dev.token)
  const owner = () => app().owner(posters,'posters')
  const reader = () => connect(dev.url,dev.read)
  await owner().mutate({...edition, act:'seed', key:'seed', event:'create',
    data:'{"remaining":1,"next":40}'})
  const before = await app().sync(posters)
  // Copy only a stopped local service. The registry, archive and unrelated
  // services stay current when a single storage image is later reverted.
  const image = async (service:'owner'|'index'|'allOwners', action:'save'|'revert')=>{
    await dev.close()
    const path = service==='owner' ? join(dir,'do','-Owner') : join(dir,service==='index'?'r2':'do')
    const saved = join(dir,'saved-'+service)
    if (action==='save') await cp(path,saved,{recursive:true})
    else {
      await rename(path,join(dir,'newer-'+service))
      await rename(saved,path)
    }
    dev = await start(dir)
  }
  return {app, owner, reader, before, image}
}

for (const audited of [false,true]) test(
  'owner storage rollback cannot reissue a '+(audited?'published':'committed, unaudited')+' last print', async t=>{
    const {app, owner, reader, before, image} = await setup(t)
    await image('owner','save')
    const receipt = await owner().mutate(sale('A'))
    assert.deepEqual(receipt.result,{order:'A', print:40})
    if (audited) await app().sync(posters)
    const status = await owner().status()
    assert.equal(status.committed.digest,receipt.digest)
    assert.equal(status.audited.seq,audited?'2':'1')
    await image('owner','revert')
    const prior=balances(reader()).provider.snapshot({asOf:[before.commit]})
    assert.equal((await prior.get(edition.type,edition.id))?.remaining,1)
    const failures = await Promise.allSettled([
      owner().get(edition.type,edition.id),
      // The DB must propagate the owner fence even with a readable projection.
      balances(reader()).db.Edition.get(edition.id),
      owner().history(),
      owner().mutate(sale('B'))
    ])
    for (const result of failures) {
      assert.equal(result.status,'rejected','pre-sale owner image accepted an operation')
      assert.match(String(result.reason),/owner_rollback|fenced|stale_owner|invalid_head|unavailable/)
    }
  })

for (const extra of [false,true]) test(
  'a divergent owner image '+(extra?'ahead of':'at')+' the committed sequence must prove the registry digest', async t=>{
    const {owner, image} = await setup(t)
    // Create an independent alternate journal at the same route. In the
    // actual fault, only its SQLite owner replaces the current database.
    await image('allOwners','save')
    const alternate = await owner().mutate(sale('B'))
    if (extra) await owner().mutate({...edition, act:'note', key:'note', event:'note', content:'later'})
    await image('owner','save')
    await image('allOwners','revert')
    const expected = await owner().mutate(sale('A'))
    assert.equal(expected.seq,alternate.seq)
    assert.equal(expected.obj,alternate.obj)
    assert.equal(expected.gen,alternate.gen)
    assert.notEqual(expected.digest,alternate.digest)
    await image('owner','revert')
    await assert.rejects(owner().get(edition.type,edition.id),/owner_rollback|fenced|stale_owner|invalid_head|unavailable/)
  })

for (const rotated of [false,true]) test(
  'default read rejects a reverted index '+(rotated?'after owner replacement':'within the same generation')+
    ' while authorized pins preserve history', async t=>{
    const {app, reader, owner, before, image} = await setup(t)
    await image('index','save')
    const saleA = await owner().mutate(sale('A'))
    const after = await app().sync(posters)
    const current = rotated ? await app().restore(posters,{
      owner:'posters', commit:after.commit, expected:after.heads[0]
    }) : after
    assert.equal(current.heads[0].gen,rotated?2:1)
    assert.equal(saleA.digest,after.heads[0].digest)
    const currentRead = async () => (await reader().query([posters],point)).pins[0].commit
    const historical = async () => (await reader().query([posters],point,{asOf:[before.commit]})).pins[0].commit
    assert.equal(await currentRead(),current.commit)
    assert.equal(await historical(),before.commit)
    await app().setReadPin(posters,'point',before.commit,null)
    assert.equal(await currentRead(),before.commit)
    // The override advertises one remaining print. Fresh balance reads must
    // still reach the sold-out owner, even across generation replacement.
    const {db,provider}=balances(reader())
    const pinned=provider.snapshot()
    assert.equal((await pinned.get(edition.type,edition.id))?.remaining,1)
    const live=await owner().get(edition.type,edition.id)
    assert(live)
    assert.equal(live.digest,current.heads[0].digest)
    assert.equal(JSON.parse(live.data).remaining,0)
    assert.equal((await provider.get(edition.type,edition.id))?.remaining,0)
    assert.equal((await db.Edition.get(edition.id))?.remaining,0)
    await assert.rejects(reader().query([posters],point,{atLeast:current.heads}),/unavailable/)
    await assert.rejects(provider.snapshot({atLeast:current.heads}).get(edition.type,edition.id),
      /required source position not covered/)
    await app().setReadPin(posters,'point',null,before.commit)
    assert.equal(await currentRead(),current.commit)
    assert.equal((await pinned.get(edition.type,edition.id))?.remaining,1)
    assert.equal((await provider.snapshot().get(edition.type,edition.id))?.remaining,0)
    await image('index','revert')
    assert.equal((await owner().status()).committed.digest,current.heads[0].digest)
    assert.equal(await historical(),before.commit)
    await assert.rejects(currentRead(),/fenced|stale_projection|unavailable/)
  })

test('public queries enforce the requested byte budget for latest and historical cuts',async t=>{
  const {app,reader,owner,before} = await setup(t)
  await owner().mutate(sale('A'))
  await app().sync(posters)
  for (const opts of [{},{asOf:[before.commit]}]) {
    const result = await reader().query([posters],point,opts)
    const maxBytes = result.stats.bytes
    assert(maxBytes>1)
    const exact = await reader().query([posters],point,{...opts,maxBytes})
    assert.deepEqual(exact.rows,result.rows)
    await assert.rejects(reader().query([posters],point,{...opts,maxBytes:maxBytes-1}),/budget/)
  }
})
