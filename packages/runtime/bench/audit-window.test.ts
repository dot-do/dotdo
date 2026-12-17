import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {createHash} from 'node:crypto'
import {copyFile,mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname,join,basename} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import test from 'node:test'
import {promisify} from 'node:util'
import {auditWindow} from './audit-window.ts'

test('unfinished evidence is not opened and private SQLite paths stay private',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'audit-unfinished-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  assert.equal((await auditWindow(dir)).status,'unfinished')
  await writeFile(join(dir,'result.json'),'{}')
  await writeFile(join(dir,'evidence.sqlite-wal'),'active')
  const result=await auditWindow(dir)
  assert.equal(result.status,'unfinished')
  assert(!JSON.stringify(result).includes(dir))
  assert.deepEqual((await readdir(dir)).sort(),['evidence.sqlite-wal','result.json'])
})

test('acknowledged local writes drive the journal while confirmations still cover every cut interval',
  {timeout:45000},async t=>{
    const {stdout}=await promisify(execFile)(process.execPath,[join(import.meta.dirname,'window.ts'),
      '--rate','5','--seconds','6','--interval','500','--shards','1','--session','--overlap',
      '--receipt','--journal','--campaign','offline-trigger-test'],{timeout:36000})
    const dir=stdout.split(' {')[0].trim()
    assert.equal(dirname(dir),tmpdir())
    assert.match(basename(dir),/^dotdo-window-checkpoint-one-session-receipt-journal-overlap-1-1-5-6-[0-9]+-[A-Za-z0-9]{6}$/)
    t.after(()=>rm(dir,{recursive:true,force:true}))
    const result=await auditWindow(dir)
    assert('replay' in result && result.exact && result.verified===30,JSON.stringify(result))
    const {meters}=JSON.parse(await readFile(join(dir,'result.json'),'utf8'))
    assert(meters.hints===30 && meters.receiptPolls>0 && meters.jointPolls>0 && meters.journalPolls>0)
    assert(meters.maxAuditDelayMs>0 && meters.maxAuditDelayMs<=5000)
  })

test('independent window audit rebuilds real cuts and rejects altered receipts, timing, objects and replay',
  {timeout:45000},async t=>{
    // Run the public local harness, including its real projector and SQLite.
    // Only copies of this test's new settled evidence are changed below.
    const {stdout}=await promisify(execFile)(process.execPath,[join(import.meta.dirname,'window.ts'),
      '--rate','5','--seconds','6','--interval','500','--session','--diagnostics','--campaign','offline-audit-test'],
      {timeout:36000})
    const dir=stdout.split(' {')[0].trim()
    assert.equal(dirname(dir),tmpdir())
    assert.match(basename(dir),/^dotdo-window-checkpoint-session-1-1-5-6-[0-9]+-[A-Za-z0-9]{6}$/)
    t.after(()=>rm(dir,{recursive:true,force:true}))
    const result=await auditWindow(dir)
    assert('replay' in result && result.exact && result.verified===30,JSON.stringify(result))
    assert.match(result.stallWitnessSha256!,/^[a-f0-9]{64}$/)
    assert(result.maxDispatchQueueMs!>=0)
    assert.equal(result.replay.queries,6)
    assert.equal(result.attempts,33)
    assert.equal(result.sessionCuts,result.cuts)
    assert.equal(result.proofs,result.cuts*6)
    assert.equal(result.sink.duplicates>=0,true)
    assert(!/bench\.example|writer-0|post-000|\/var\/|checkpoint-session/.test(JSON.stringify(result)))
    assert.deepEqual((await readdir(dir)).sort(),['evidence.sqlite','result.json'])
    const scratch=await mkdtemp(join(tmpdir(),'audit-copy-'))
    t.after(()=>rm(scratch,{recursive:true,force:true}))
    const path=join(scratch,'evidence.sqlite')
    const report=join(scratch,'result.json')
    const copy=async(sql:string, patch?:Record<string,unknown>)=>{
      await copyFile(join(dir,'evidence.sqlite'),path)
      const db=new DatabaseSync(path)
      try {
        db.exec(sql)
        if(patch) db.prepare("UPDATE events SET value=json_patch(value,?) WHERE kind='result'").run(JSON.stringify(patch))
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      } finally {db.close()}
      const json=JSON.parse(await readFile(join(dir,'result.json'),'utf8'))
      const bytes=await readFile(path)
      // Re-seal the file to challenge cross-checks behind the outer hash.
      await writeFile(report,JSON.stringify({...json,...patch,
        sha256:createHash('sha256').update(bytes).digest('hex'),evidenceBytes:bytes.length}))
      return auditWindow(scratch)
    }
    for(const [sql,problem] of [
      ['DELETE FROM dispatch WHERE idx=1','dispatch_timing'],
      ['UPDATE dispatch SET at=0 WHERE idx=1','dispatch_timing'],
      ["UPDATE arrivals SET receipt=json_set(receipt,'$.inputHash','bad') WHERE idx=1",'receipt'],
      ["UPDATE journal SET raw=json_set(raw,'$.content','bad') WHERE idx=1",'version_or_chain'],
      ['UPDATE journal SET queryMs=queryMs-100 WHERE idx=1','latencies'],
      ['DELETE FROM objects WHERE rowid=1','sink_coverage'],
      ["UPDATE events SET value=json_set(value,'$.proof[1]','bad') WHERE kind='cut'",'query_proof'],
      ["UPDATE events SET value=json_set(value,'$.compact',0) WHERE kind='cut'",'maintenance'],
      ["UPDATE events SET value=json_set(value,'$.previous','bad') WHERE kind='interruption'",'interruption']
    ]) {
      const verdict=await copy(sql)
      assert(verdict.status==='invalid',sql)
      if(problem==='sink_coverage') assert.match(verdict.problem,/sink_coverage|sink_counters/)
      // A single changed timestamp can leave every nearest-rank percentile intact.
      else if(problem==='latencies') assert.match(verdict.problem,/^(latencies|first_visible_timestamp|clock_drift)$/)
      else assert.equal(verdict.problem,problem)
    }
    const original=JSON.parse(await readFile(join(dir,'result.json'),'utf8'))
    const partial=await copy('',{stalls:{...original.stalls,unfinished:1}})
    assert(partial.status==='invalid' && partial.problem==='diagnostic_witness')
    const bad=await copy('',{replay:{...original.replay,pin:{...original.replay.pin,commit:'f'.repeat(64)}}})
    assert(bad.status==='invalid' && bad.problem==='replay_commit')
    await writeFile(path,'damaged')
    assert.equal((await auditWindow(scratch)).status,'invalid')
    const rejected=await copy('',{pass:false,observerLimited:true,
      meters:{...original.meters,observerMisses:2,missedTicks:2},
      failures:[...original.failures,{stage:'observer',at:0,message:'synthetic private message'}]})
    assert(rejected.status==='rejected' && rejected.exact && !rejected.pass)
    assert(rejected.failures.includes('observer'))
    assert(!JSON.stringify(rejected).includes('private message'))
  })
