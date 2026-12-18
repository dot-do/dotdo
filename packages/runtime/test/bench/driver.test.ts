import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { test, type TestContext } from 'node:test'
import { runTrial, type Trial } from '../../bench/driver.ts'
import { connect } from '../../src/client.ts'
import { posters, start } from '../start.ts'

async function screen(t:TestContext, count:number):Promise<Trial> {
  const dir=await mkdtemp(join(tmpdir(),'dotdo-trial-test-'))
  const space={...posters,owners:Array.from({length:count},(_,i)=>'owner-'+i),
    order:count===1?'strict' as const:'vector' as const}
  const dev=await start(dir,[space])
  t.after(async()=>{await dev.close();await rm(dir,{recursive:true,force:true})})
  const archive=async()=>{
    const root=join(dir,'archive')
    const names=(await readdir(root)).filter(k=>k.endsWith('.ndjson'))
    return Promise.all(names.map(async key=>({key,bytes:await readFile(join(root,key))})))
  }
  return {client:connect(dev.url,dev.token),space,archive,id:'screen-'+count,
    seconds:1,rate:count===1 ? 18:count,intervalMs:count===100 ? 500:150}
}

for (const count of [1,10,100]) test('open-loop admission and independent cut evidence across '+count+' owners',
  {timeout:30000},async t=>{
    const trial=await screen(t,count)
    const metrics=await runTrial(trial)
    assert(metrics.exact,JSON.stringify(metrics.failures))
    assert.equal(metrics.scored,false)
    for (const n of [metrics.offered,metrics.accepted,metrics.committed,metrics.sinkVerified,
      metrics.queryable,metrics.verified]) assert.equal(n,trial.rate)
    assert.equal(metrics.finalPending,0)
    assert.equal(metrics.meters.retries,Math.ceil(trial.rate/10))
    assert.equal(metrics.meters.mutationAttempts,trial.rate+metrics.meters.retries)
    assert.equal(metrics.shadow?.owners,count)
    if (count===1) {
      assert.equal(metrics.shadow?.deletedDocuments,2)
      assert.equal(metrics.shadow?.deletedEdges,4)
    }
    assert(metrics.meters.successfulCompactions>0)
    assert(metrics.meters.footerBytes>0)
    assert(metrics.meters.archiveReadBytes>0)
    assert.equal(metrics.timings.commitToQuery.n,trial.rate)
    assert(metrics.samples.every(s=>s.commitRowMs && s.received && s.queryMs && s.sinkObservedMs))
    assert(metrics.cuts.at(-1)?.compact)
    assert.equal(metrics.pass,metrics.failures.length===0)
  })

test('a missing independent archive cannot earn credit for visible answers', async t=>{
  const trial=await screen(t,1)
  const metrics=await runTrial({...trial,rate:10,seconds:.3,archive:async()=>[]})
  assert.equal(metrics.pass,false)
  assert.equal(metrics.exact,false)
  assert.equal(metrics.accepted,3)
  assert.equal(metrics.committed,3)
  assert.equal(metrics.sinkVerified,0)
  assert.equal(metrics.queryable,3)
  assert.equal(metrics.unresolved,3)
  assert((metrics.oldestPendingMs ?? 0)>0)
  assert.equal(metrics.verified,0)
  assert(metrics.failures.some(f=>f.stage==='sink audit'))
})

test('rejects oversized local screens before accepting writes, and rejects reused owners', async t=>{
  const trial=await screen(t,1)
  await assert.rejects(runTrial({...trial,maxOffered:1}),/screen admission/)
  await assert.rejects(runTrial({...trial,seconds:3600}),/screen admission/)
  const owner=trial.client.owner(trial.space,trial.space.owners[0])
  assert.equal((await owner.status()).receipts,0)
  await owner.mutate({act:'prior',step:0,key:'prior',type:'Post',id:'other',data:'{}',event:'create'})
  const result=await runTrial(trial)
  assert.equal(result.offered,0)
  assert.equal(result.pass,false)
  assert.match(result.failures[0].message,/fresh owners/)
})
