import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { connect } from '../src/client.ts'
import { posters, start } from '../test/start.ts'
import { arm, price, runTrial, type Sustained } from './sustained.ts'

async function trial(t:TestContext, count=1):Promise<Sustained> {
  const dir=await mkdtemp(join(tmpdir(),'dotdo-stream-test-'))
  const space={...posters,owners:Array.from({length:count},(_,i)=>'writer-'+i),
    order:count===1?'strict' as const:'vector' as const}
  const dev=await start(dir,[space],[space],'checkpoint')
  t.after(async()=>{await dev.close();await rm(dir,{recursive:true,force:true})})
  const files=join(dir,'archive')
  return {client:connect(dev.url,dev.token),space,id:'run-'+count,campaignId:'test',
    revision:'test',variant:'checkpoint',evidencePath:join(dir,'evidence.sqlite'),
    rate:30,seconds:3,intervalMs:200,ramp:[30,60],recoveryHours:24,
    archive:{list:async()=>(await readdir(files)).filter(s=>s.endsWith('.ndjson')),
      read:key=>readFile(join(files,key))}}
}

for (const n of [1,10]) test('streams real owner receipts, interrupted publication and isolated replay across '+n+' owners',
  {timeout:30000},async t=>{
    const config=await trial(t,n)
    const result=await runTrial(config)
    assert(result.exact,JSON.stringify(result.failures))
    assert(result.recoveredUnderLoad,JSON.stringify({failures:result.failures,meters:result.meters,cuts:result.cuts}))
    assert.equal(result.offered,90)
    assert.equal(result.verified,90)
    assert.equal(result.replay?.count,90)
    assert.equal(result.meters.attempts,99)
    assert.equal(result.timings.responseToQuery.n,90)
    assert.equal(result.timings.commitToQuery.n,90)
    assert.equal(result.finalPending,0)
    assert.equal(result.scored,false)
    assert.throws(()=>arm(result,result,result,{runId:result.id,recoveryHours:24,charges:[]},
      {source:'local',errorBoundMs:0}),/requires an hour/)
    assert.equal(result.capacityFailure,false)
    assert(result.meters.compactions>=2)
    assert(result.meters.archiveReads>0)
    const db=new DatabaseSync(result.evidencePath,{readOnly:true})
    try {
      assert.equal(db.prepare('SELECT count(*) n FROM arrivals WHERE receipt IS NOT NULL').get()!.n,90)
      assert.equal(db.prepare('SELECT count(*) n FROM journal WHERE seen IS NOT NULL').get()!.n,90)
      assert.equal(db.prepare("SELECT count(*) n FROM events WHERE kind='interruption'").get()!.n,1)
    } finally { db.close() }
    await assert.rejects(runTrial(config),/EEXIST/)
  })

test('refuses a missing sink, oversized campaigns and unguarded hosted actions',async t=>{
  const config=await trial(t)
  await assert.rejects(runTrial({...config,maxOffered:1}),/admission/)
  await assert.rejects(runTrial({...config,format:'pipeline'}),/hosted guard/)
  const result=await runTrial({...config,seconds:1,intervalMs:100,archive:{...config.archive,list:async()=>[]}})
  assert.equal(result.pass,false)
  assert.equal(result.verified,0)
  assert.equal(result.capacityFailure,false)
  assert(result.failures.some(f=>f.stage==='sink recheck'),JSON.stringify(result.failures))
})

test('a fabricated receipt cannot earn capacity or exactness credit',async t=>{
  const config=await trial(t)
  const client={...config.client,owner:(...args:Parameters<typeof config.client.owner>)=>{
    const owner=config.client.owner(...args)
    return {...owner,mutate:async(...params:Parameters<typeof owner.mutate>)=>{
      const receipt=await owner.mutate(...params)
      return {...receipt,seq:'998'}
    }}
  }}
  const result=await runTrial({...config,client})
  assert.equal(result.pass,false)
  assert.equal(result.exact,false)
  assert.equal(result.capacityFailure,false)
  assert(result.failures.some(f=>f.message.includes('receipt')),JSON.stringify(result.failures))
})

test('rejects incomplete or duplicated price evidence',()=>{
  const line={meter:'owner-reads',covers:['sourceSQL' as const],unit:'row',quantity:1,
    usdPerUnit:0,priceSource:'test',measurementSource:'test'}
  assert.throws(()=>price({runId:'run',recoveryHours:24,charges:[line]}),/incomplete cost boundary/)
  assert.throws(()=>price({runId:'run',recoveryHours:24,charges:[line,line]}),/duplicate/)
})

test('a generator admission limit is never a failed higher rate',async t=>{
  const config=await trial(t)
  const result=await runTrial({...config,seconds:1,intervalMs:100,maxCalls:30})
  assert.equal(result.pass,false)
  assert.equal(result.capacityFailure,false)
  assert(result.failures.some(f=>f.message.includes('call limit')))
})

test('corrupt pinned reverse reads are rejected independently of answer metadata',async t=>{
  const config=await trial(t)
  const client={...config.client,query:async(...args:Parameters<typeof config.client.query>)=>{
    const answer=await config.client.query(...args)
    if (args[1].kind==='incoming' && answer.rows.length>0) answer.rows.pop()
    return answer
  }}
  const result=await runTrial({...config,client})
  assert.equal(result.pass,false)
  assert.equal(result.verified,0)
  assert.equal(result.capacityFailure,false)
  assert(result.failures.some(f=>f.message.includes('timed answer mismatch')))
})
