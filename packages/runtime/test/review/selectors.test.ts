import {test, type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createDurableProvider} from 'ai-database/durable'
import {connect} from '../../src/client.ts'
import {writer,type Space} from '../../src/definition.ts'
import {posters,start} from '../start.ts'

const space:Space = {...posters, order:'vector', owners:['east','west']}
const type = 'Post', id = '0'
const links = [{verb:'about',ref:'https://schema.org.ai/Dataset',deleted:0 as const}]

async function setup(t:TestContext) {
  const dir = await mkdtemp(join(tmpdir(),'dotdo-review-'))
  const dev = await start(dir,[space])
  t.after(async()=>{await dev.close(); await rm(dir,{recursive:true,force:true})})
  const app = connect(dev.url,dev.token)
  await app.owner(space,writer(space,type,id)).mutate({type,id,act:'post',step:0,key:'post',event:'create',
    data:'{"price":null}',rels:links})
  const pin = await app.sync(space)
  return {reader:connect(dev.url,dev.read),asOf:[pin.commit]}
}

test('a stale owner mapping cannot turn an existing record and its links into a miss',async t=>{
  const {reader} = await setup(t)
  const correct = writer(space,type,id)
  const wrong = space.owners.find(name=>name!==correct)!
  const stale = createDurableProvider({scope:space,client:reader,route:()=>wrong})
  const fresh = createDurableProvider({scope:space,client:reader,route:()=>correct})
  assert.equal((await fresh.get(type,id))?.$id,id)
  assert.deepEqual(await reader.owner(space,correct).links(type,id),links)
  await assert.rejects(stale.get(type,id),/wrong_owner|stale_route/)
  await assert.rejects(reader.owner(space,wrong).links(type,id),/wrong_owner|stale_route/)
})

test('the public client cannot serialize non-finite numbers into a null equality match',async t=>{
  const {reader,asOf} = await setup(t)
  const nullable = await reader.query([space],{kind:'where',type,where:{price:null}},{asOf})
  assert.deepEqual(nullable.rows.map(doc=>doc.id),[id])
  for (const price of [Number.NaN,Infinity,-Infinity]) {
    const invalid = {kind:'where' as const,type,where:{price}}
    await assert.rejects(reader.query([space],invalid,{asOf}),/invalid|non.finite|unsafe_number/)
    await assert.rejects(reader.querySession([space],[invalid],{asOf}),/invalid|non.finite|unsafe_number/)
  }
})
