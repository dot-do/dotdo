import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { gzipSync } from 'node:zlib'
import type { Version } from 'digital-objects/durable-contract'
import { sendSealed } from '../src/sealed.ts'
import { notices, segmentRows, runTrial as screen } from './driver.ts'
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

test('shared reads preserve all six independent answers and charge each GET once',async t=>{
  const config=await trial(t)
  const result=await runTrial({...config,readSession:true})
  assert(result.exact,JSON.stringify(result.failures))
  assert.equal(result.meters.sessions,result.cuts)
  assert(result.meters.query>=6*result.cuts)
  assert(result.meters.sessionHits>0)
  assert.equal(result.verified,90)
})

test('a session with a missing answer earns no credit',async t=>{
  const config=await trial(t)
  const client={...config.client,querySession:async(...args:Parameters<typeof config.client.querySession>)=>{
    const reply=await config.client.querySession(...args)
    reply.answers.pop()
    return reply
  }}
  const result=await runTrial({...config,readSession:true,client})
  assert.equal(result.pass,false)
  assert.equal(result.exact,false)
  assert.equal(result.verified,0)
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

test('draining a valid prefix after a failed mutation does not certify the offered run',async t=>{
  const config=await trial(t)
  const client={...config.client,owner:(...args:Parameters<typeof config.client.owner>)=>{
    const owner=config.client.owner(...args)
    return {...owner,mutate:async(...params:Parameters<typeof owner.mutate>)=>{
      if(params[0].act==='bench-000001') throw new TypeError('fetch failed')
      return owner.mutate(...params)
    }}
  }}
  const result=await runTrial({...config,client,rate:2,ramp:[2,4],intervalMs:500})
  assert.equal(result.offered,2)
  assert.equal(result.accepted,1)
  assert.equal(result.replay?.count,1)
  assert.equal(result.pass,false)
  assert.equal(result.exact,false)
  assert.equal(result.verified,0)
  assert.equal(result.capacityFailure,false)
  assert(result.failures.some(f=>f.stage==='mutation'))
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

// Produce envelopes with the real sender, then independently inspect bytes as
// if read from a private sink. The test never opens a managed service.
async function sealed(config:Sustained) {
  const privateFiles=new Map<string,Buffer>()
  const archive={
    list:config.archive.list,
    read:async(key:string)=>{
      const body=Buffer.from(await config.archive.read(key))
      const rows=body.toString().trimEnd().split('\n').map(line=>JSON.parse(line) as Version)
      const output:{payload:string}[]=[]
      await sendSealed({
        async put(path,text) {
          const file=Buffer.from(text)
          privateFiles.set(path,file)
          return {size:file.length}
        },
        async get(){ throw Error('unexpected producer read') },
      },{async send(batch){output.push(...batch)}},rows)
      // An identical redelivery must never turn into another verified change.
      return gzipSync(JSON.stringify([...output,...output])+'\n')
    },
  }
  const readSegment=async(sha:string)=>{
    assert.match(sha,/^[0-9a-f]{64}$/)
    const file=privateFiles.get('segments/'+sha+'.ndjson')
    assert(file,'missing test segment')
    return file
  }
  return {archive,readSegment,format:'pipeline' as const}
}

test('short verifier expands compressed notices, rechecks duplicates and rejects changed bytes',async t=>{
  const config=await trial(t)
  const {archive,readSegment,format}=await sealed(config)
  const result=await screen({space:config.space,client:config.client,id:'sealed-short',rate:20,seconds:1,
    intervalMs:200,format,readSegment,archive:async()=>Promise.all((await archive.list()).map(async key=>
      ({key,bytes:await archive.read(key)})))})
  assert(result.exact,JSON.stringify(result.failures))
  assert.equal(result.verified,20)
  assert.equal(result.finalProof?.duplicates,20)
  assert(result.meters.segmentReads>0 && result.meters.segmentReadBytes>0 && result.noticeProof.length)
  const n=result.noticeProof[0].notices[0]
  const bytes=await readSegment(n.sha)
  const changed=Buffer.from(bytes)
  changed[0]^=1
  assert.throws(()=>segmentRows(n,changed),/checksum/)
  assert.throws(()=>segmentRows({...n,route:'0'.repeat(64)},bytes),/route/)
  assert.throws(()=>segmentRows({...n,digest:'0'.repeat(64)},bytes),/terminal/)
  const raw=JSON.stringify(n)
  assert.throws(()=>notices(Buffer.from('{"payload":"a","payload":'+JSON.stringify(raw)+'}')),/wrapper/)
  for (const payload of [raw+' ',JSON.stringify({...n,sha:'../inbox'}),JSON.stringify({...n,count:0})])
    assert.throws(()=>notices(Buffer.from(JSON.stringify({payload}))))
})

test('sustained verifier handles progressive polls and multiple replay batches from sealed evidence',
  {timeout:30000},async t=>{
    const config=await trial(t)
    const result=await runTrial({...config,...await sealed(config),rate:104,seconds:5,intervalMs:500,
      ramp:[104,208],guard:()=>{}})
    assert(result.exact,JSON.stringify(result.failures))
    assert.equal(result.verified,520)
    assert.equal(result.replay?.publications,2)
    assert.equal(result.meters.duplicates,520)
    assert(result.meters.segmentReadBytes>0 && result.meters.segmentReads>0)
    assert(result.recoveredUnderLoad)
  })
