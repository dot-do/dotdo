import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { Delta } from 'digital-objects/durable-contract'
import { BranchInterrupted, applyPlan, planFork, planMerge, planUndo } from '../../src/branches.ts'
import { connect } from '../../src/client.ts'
import { writer, identity, type Space } from '../../src/definition.ts'
import type { Pin, Query } from '../../src/projection/model.ts'
import { posters, start } from '../start.ts'
import { auditHistory } from '../oracle/history.ts'
import { verifyShadow } from '../oracle/shadow.ts'

const live: Space = { ...posters, order:'vector', owners:['east','west'] }
const trial = { ...live, branch:'review', variant:'B' }
const holdout = { ...trial, variant:'C' }
const dataset = 'https://schema.org.ai/Dataset'
const repo = 'https://github.com/vercel/next.js'
const type = 'Post'
const a = '0'
let b = '1'
while (writer(live,type,b) === writer(live,type,a)) b = String(Number(b)+1)
const about = (ref:string, deleted:0|1=0): Delta => ({verb:'about', ref, deleted})
const probes: Query[] = [
  {kind:'point', type, id:a}, {kind:'point', type, id:b}, {kind:'where', where:{side:'branch'}},
  {kind:'outgoing', id:b}, {kind:'incoming', target:dataset}, {kind:'incoming', target:repo},
  {kind:'incoming', target:repo, match:'base'}, {kind:'incoming', target:'github.com', match:'domain'},
]
const fields = (id:string, act:string) => ({id, type, act, key:act, step:0, event:'edit'})

test('two-owner fork, competing edits, explicit merge, lost reply and restart, then undo with old cuts', async t => {
  const dir = await mkdtemp(join(tmpdir(),'dotdo-branches-'))
  const spaces = [live, trial, holdout]
  let dev = await start(dir,spaces)
  t.after(async () => { await dev.close(); await rm(dir,{recursive:true,force:true}) })
  let client = connect(dev.url,dev.token)
  const owner = (space:Space, id:string) => client.owner(space,writer(space,type,id))
  const answer = async (pin:Pin, q:Query) =>
    (await client.query([pin.scope],q,{asOf:[pin.commit]})).rows
  const verify = async (space:Space, pin:Pin) => {
    const sources = space.owners.map(o => client.owner(space,o))
    const heads = await Promise.all(sources.map(async s => (await s.status()).committed))
    const history = (await Promise.all(sources.map(s => s.history()))).flat()
    const model = auditHistory(heads,history)
    return verifyShadow(model,[identity(space)],
      q => client.query([space],q,{asOf:[pin.commit]}), probes)
  }

  for (const id of [a,b]) await owner(live,id).mutate({...fields(id,'add'+id),
    data:'{ "side": "base", "wide":18446744073709551615 }', content:'book',
    rels:[about(repo),about(dataset)], expected:'0'})
  const base = await client.sync(live)
  await owner(holdout,a).mutate({...fields(a,'holdout'), data:'{}', rels:[about(dataset)]})
  const other = await client.sync(holdout)
  const forkPlan = await planFork(client,base,trial)
  await assert.rejects(planFork(client,base,{...trial,tenant:'hidden'}),/wrong_branch_scope/)
  await assert.rejects(applyPlan(client,{...forkPlan, id:'0'.repeat(64)}),/invalid_branch_plan/)
  await assert.rejects(applyPlan(connect(dev.url,dev.read),forkPlan),/forbidden/)
  const [fork] = await Promise.all([
    applyPlan(client, forkPlan),
    owner(live,'late').mutate({...fields('late','arrived'), data:'{"side":"live only"}'})
  ])
  assert.equal((await answer(fork.pin,{kind:'point',id:'late'})).length,0)
  assert.equal((await answer(fork.pin,probes[4])).length,2)
  assert.equal(fork.receipts.length,2)
  assert.equal((await owner(trial,a).get(type,a))!.data, '{ "side": "base", "wide":18446744073709551615 }')
  await assert.rejects(planFork(client,base,trial),/branch_not_empty/)
  await owner(live,a).mutate({...fields(a,'live-change'),data:'{"side":"live"}'})
  await owner(trial,a).mutate({...fields(a,'branch-change'),data:'{"side":"branch"}',
    rels:[about(dataset,1), about(repo,1), about(repo+'/issues')]})
  await owner(trial,b).mutate({...fields(b,'branch-delete'),deleted:1})
  await owner(trial,'new').mutate({...fields('new','branch-add'),data:'{"new":true}',
    rels:[about(repo+'-old'),about(dataset+'-old')]})
  const branch = await client.sync(trial,{reverse:false})
  const target = await client.sync(live)
  assert.equal((await answer(branch,probes[4])).length,0)
  assert.equal((await answer(branch,probes[6])).length,1)
  assert.equal((await answer(branch,probes[7])).length,2)
  await assert.rejects(planMerge(client,{...fork,receipts:[fork.receipts[0]]},branch,live,target),
    /invalid_branch_result/)
  const fabricated = structuredClone(fork)
  fabricated.receipts[0].inputHash = '1'.repeat(64)
  await assert.rejects(planMerge(client,fabricated,branch,live,target), /invalid_branch_history/)
  const proposed = await planMerge(client,fork,branch,live,target)
  assert.deepEqual(proposed.conflicts.map(c=>[c.type,c.id]),[[type,a]])
  await assert.rejects(applyPlan(client,proposed),/unresolved_branch_conflicts/)
  await assert.rejects(planMerge(client,fork,branch,live,target,[{type,id:b,take:'target'}]),/extraneous/)
  assert.equal((await planMerge(client,fork,branch,live,target,[{type,id:a,take:'target'}])).changes,2)
  const resolved = await planMerge(client,fork,branch,live,target,[{type,id:a,take:'source'}])
  assert.equal(resolved.changes,3)
  const saved = JSON.stringify(resolved)
  const faulty = connect(dev.url,dev.token,async (input,init) => {
    const reply = await fetch(input,init)
    if (String(input).endsWith('/mutate') && reply.ok) {
      await reply.arrayBuffer()
      throw Error('lost promotion reply')
    }
    return reply
  })
  await assert.rejects(applyPlan(faulty,resolved),/lost promotion reply/)
  const current = await Promise.all(live.owners.map(o=>client.owner(live,o).status()))
  const count = current.reduce((total,s)=>total+Number(s.committed.seq),0)
  assert.equal(count,target.heads.reduce((total,h)=>total+Number(h.seq),0)+1)
  await dev.close()
  dev = await start(dir,spaces)
  client = connect(dev.url,dev.token)
  const applied = await applyPlan(client,JSON.parse(saved))
  assert.deepEqual((await applyPlan(client,JSON.parse(saved))).receipts,applied.receipts)
  assert.equal(applied.receipts.length,3)
  const after = await verify(live,applied.pin)
  assert.equal(after.deletedDocuments,1)
  assert.equal((await answer(applied.pin,probes[4])).length,0)
  assert.equal((await answer(applied.pin,{kind:'point',id:'late'})).length,1)
  assert.equal((await answer(target,probes[4])).length,2)
  const undo = await applyPlan(client,await planUndo(client,applied))
  assert.equal(undo.receipts.length,3)
  assert.equal((await verify(live,undo.pin)).deletedDocuments,1)
  assert.equal((await answer(undo.pin,probes[4])).length,2)
  assert.equal((await answer(undo.pin,probes[5])).length,2)
  assert.equal((await answer(undo.pin,{kind:'point',id:'new'})).length,0)
  assert.equal((await answer(applied.pin,probes[4])).length,0)
  assert.equal((await owner(live,a).get(type,a))!.data,'{"side":"live"}')
  assert.equal((await answer(base,probes[4])).length,2)
  assert.deepEqual(await client.sync(holdout),other)
  assert.deepEqual(await client.sync(trial),branch)
  await assert.rejects(applyPlan(client,resolved),/branch_head_conflict/)
})

test('a write after planning cannot masquerade as a committed prefix, even before publication', async t => {
  const dir = await mkdtemp(join(tmpdir(),'dotdo-branch-race-'))
  const branch = {...posters,branch:'candidate'}
  const dev = await start(dir,[posters,branch])
  t.after(async () => { await dev.close(); await rm(dir,{recursive:true,force:true}) })
  const client = connect(dev.url,dev.token)
  await client.owner(posters,'posters').mutate({...fields(a,'seed'),data:'{}'})
  const plan = await planFork(client,await client.sync(posters),branch)
  const target = client.owner(branch,'posters')
  await target.mutate({...fields('unrelated','racing'),data:'{}'})
  await assert.rejects(applyPlan(client,plan),/head_conflict/)
  assert.equal(await target.get(type,a),null)
  assert.equal((await target.history()).length,1)
})

test('owner guard rejects an intervening write after preflight even if it touched a different record', async t => {
  const dir = await mkdtemp(join(tmpdir(),'dotdo-branch-guard-'))
  const branch = {...posters,branch:'candidate'}
  const dev = await start(dir,[posters,branch])
  t.after(async () => { await dev.close(); await rm(dir,{recursive:true,force:true}) })
  const client = connect(dev.url,dev.token)
  await client.owner(posters,'posters').mutate({...fields(a,'seed'),data:'{}'})
  const plan = await planFork(client,await client.sync(posters),branch)
  const target = client.owner(branch,'posters')
  const competing = connect(dev.url,dev.token,async (input,init) => {
    if (String(input).endsWith('/mutate')) {
      await target.mutate({...fields('unrelated','racing'),data:'{}'})
    }
    return fetch(input,init)
  })
  await assert.rejects(applyPlan(competing,plan), /head_conflict/)
  assert.equal(await target.get(type,a),null)
  assert.equal((await target.history()).length,1)
})

test('foreground write after the first commit reports partial progress and survives explicit replanning', async t => {
  const dir = await mkdtemp(join(tmpdir(),'dotdo-branch-compete-'))
  const dev = await start(dir,[live,trial])
  t.after(async () => { await dev.close(); await rm(dir,{recursive:true,force:true}) })
  const client = connect(dev.url,dev.token)
  const owner = (space:Space, id:string) => client.owner(space,writer(space,type,id))
  for (const id of [a,b]) await owner(live,id).mutate({...fields(id,'seed-'+id),data:'{}'})
  const base = await client.sync(live)
  const fork = await applyPlan(client,await planFork(client,base,trial))
  for (const id of [a,b]) {
    await owner(trial,id).mutate({...fields(id,'edit-'+id),data:'{"side":"branch"}'})
  }
  const source = await client.sync(trial)
  const merge = await planMerge(client,fork,source,live,base)
  let competing = true
  const racing = connect(dev.url,dev.token,async (input,init) => {
    const response = await fetch(input,init)
    if (competing && String(input).endsWith('/mutate') && response.ok) {
      competing = false
      await owner(live,a).mutate({...fields(a,'foreground'),data:'{"side":"foreground"}'})
    }
    return response
  })
  await assert.rejects(applyPlan(racing,merge), (error:unknown) => {
    assert(error instanceof BranchInterrupted)
    assert.match(error.message,/head_conflict/)
    assert.equal(error.planId,merge.id)
    assert.equal(error.confirmed.length,2)
    return true
  })
  await assert.rejects(applyPlan(client,merge),/branch_head_conflict/)
  const current = await client.sync(live)
  const next = await planMerge(client,fork,source,live,current)
  assert.deepEqual(next.conflicts.map(c => c.id),[a])
  const resolved = await planMerge(client,fork,source,live,current,[{type,id:a,take:'target'}])
  assert.equal((await applyPlan(client,resolved)).receipts.length,0)
  assert.equal((await owner(live,a).get(type,a))!.data,'{"side":"foreground"}')
  assert.equal((await owner(live,b).get(type,b))!.data,'{"side":"branch"}')
})
