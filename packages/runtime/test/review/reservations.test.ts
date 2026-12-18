import test, {type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {connect} from '../../src/client.ts'
import {applyPlan,planFork,planMerge,planUndo} from '../../src/branches.ts'
import {posters, start} from '../start.ts'

const trial = {...posters,branch:'experiment',variant:'B'}
const record = {type:'Edition',id:'ferry'}
const sale = (order:string,key=order) => ({
  ...record, act:key, key, step:0, event:'reserve', reserve:{order}
})
const claimError = /reservation|claim|order_conflict/

async function fixture(t:TestContext, remaining:number) {
  const dir = await mkdtemp(join(tmpdir(),'dotdo-sales-'))
  const dev = await start(dir,[posters,trial])
  t.after(async()=>{await dev.close();await rm(dir,{recursive:true,force:true})})
  const app = connect(dev.url,dev.token)
  const live = app.owner(posters,'posters'), branch = app.owner(trial,'posters')
  await live.mutate({...record, act:'seed', key:'seed', step:0, event:'create',
    data:JSON.stringify({remaining,next:40})})
  return {app, live, branch}
}

test('a materialized fork cannot sell the same order after its link was removed', async t=>{
  const {app,live,branch} = await fixture(t,2)
  const receipt = await live.mutate(sale('A'))
  assert.deepEqual(receipt.result,{order:'A',print:40})
  await live.mutate({...record,act:'unlink',key:'unlink',step:0,event:'unlink',
    rels:[{verb:'reservedBy',ref:'A',deleted:1}]})
  await assert.rejects(live.mutate(sale('A','second')),/order_conflict/)
  const pin = await app.sync(posters)
  // Copying historical claims and explicitly rejecting an unsafe fork both
  // preserve the invariant. Copying only visible links loses the claim.
  await assert.rejects(async()=>{
    await applyPlan(app,await planFork(app,pin,trial))
    await branch.mutate(sale('A','second'))
  },claimError)
  assert.deepEqual((await live.status()).committed,pin.heads[0])
})

test('resolving a record conflict cannot erase a competing finalized sale', async t=>{
  const {app,live,branch} = await fixture(t,1)
  const base = await app.sync(posters)
  const fork = await applyPlan(app,await planFork(app,base,trial))
  assert.deepEqual((await live.mutate(sale('A'))).result,{order:'A',print:40})
  assert.deepEqual((await branch.mutate(sale('B'))).result,{order:'B',print:40})
  const source = await app.sync(trial), target = await app.sync(posters)
  try {
    const resolved = await planMerge(app,fork,source,posters,target,[{...record,take:'source'}])
    if (resolved.conflicts.length) {
      assert(resolved.conflicts.some(c=>c.type===record.type && c.id===record.id))
      await assert.rejects(applyPlan(app,resolved),/unresolved_branch_conflicts/)
    } else await assert.rejects(applyPlan(app,resolved),claimError)
  } catch (error) {
    if (error instanceof assert.AssertionError) throw error
    assert.match(String(error),claimError)
  }
  assert.deepEqual((await live.status()).committed,target.heads[0])
  assert.deepEqual(await live.links(record.type,record.id),[{verb:'reservedBy',ref:'A',deleted:0}])
})

test('generic promotion and undo cannot reissue a finalized print in the same generation', async t=>{
  const {app,live,branch} = await fixture(t,1)
  const base = await app.sync(posters)
  const fork = await applyPlan(app,await planFork(app,base,trial))
  assert.deepEqual((await branch.mutate(sale('A'))).result,{order:'A',print:40})
  const source = await app.sync(trial)
  let promoted = false
  try {
    const plan = await planMerge(app,fork,source,posters,base)
    if (plan.conflicts.length) {
      assert(plan.conflicts.some(c=>c.type===record.type && c.id===record.id))
      await assert.rejects(applyPlan(app,plan),/unresolved_branch_conflicts/)
      assert.deepEqual((await live.status()).committed,base.heads[0])
      return
    }
    const result = await applyPlan(app,plan)
    promoted = true
    await assert.rejects(live.mutate(sale('B')),/sold_out/)
    await applyPlan(app,await planUndo(app,result))
  } catch (error) {
    if (error instanceof assert.AssertionError) throw error
    assert.match(String(error),claimError)
  }
  // An undo must not restore availability of an already issued print.
  if (promoted) await assert.rejects(live.mutate(sale('B')),/sold_out/)
  else assert.deepEqual((await live.status()).committed,base.heads[0])
})
