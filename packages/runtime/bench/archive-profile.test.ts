import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {existsSync,mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import test from 'node:test'
import type {ArchiveScan,ArchiveStats} from '../src/local.ts'
import {fingerprint,laneVariant,settleChild} from './archive-profile.ts'
import {archiveVerifier,auditWindow} from './audit-window.ts'

const wall=1700000000000
const mode='lanes-only',variant=laneVariant(mode,2),id=variant+'-1-1-2-30-'+wall
const campaign='receipt-'+wall
const digest=(text:string)=>createHash('sha256').update(text).digest('hex')

test('the parent seals a paired result only after teardown and a matching normal exit',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'dotdo-window-'+id+'-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const pending=join(dir,'result.pending'),file=join(dir,'result.json')
  const source=JSON.stringify({id,campaignId:campaign,variant,pass:true})
  writeFileSync(pending,source)
  const good={status:0,signal:null}
  mkdirSync(join(dir,'state'))
  assert.throws(()=>settleChild(dir,campaign,variant,good),/cleanup/)
  rmSync(join(dir,'state'),{recursive:true})
  for(const exit of [{status:1,signal:null},{status:null,signal:'SIGTERM'},
    {status:0,signal:'SIGKILL'},{...good,error:new Error('timeout')}])
    assert.throws(()=>settleChild(dir,campaign,variant,exit),/trial exit/)
  assert.throws(()=>settleChild(dir,campaign,'checkpoint',good),/trial exit/)
  assert.equal((await auditWindow(dir)).status,'unfinished')
  assert(!existsSync(file))
  assert.equal(settleChild(dir,campaign,variant,good).hash,digest(source))
  assert(existsSync(file) && !existsSync(pending))
})

// A small synthetic timeline exercises only the independent host accounting.
// No Worker, network, wall-clock wait or retained trial is needed.
function fixture(width:2|4=2) {
  const mode=width===4?'lanes4':'lanes-only'
  const variant=laneVariant(mode,width),id=variant+'-1-1-2-30-'+wall
  const totals=(n:number)=>{
    const pair=[{files:n,bytes:11*n},{files:n,bytes:13*n}]
    return width===2?pair:[{files:0,bytes:0},...pair,{files:0,bytes:0}]
  }
  const hashes:Record<string,string>=fingerprint()
  const dotdo='a'.repeat(40),primitives='b'.repeat(40),bundle=digest('worker')
  const revision={...hashes,dotdo,primitives,bundle,archiveMode:mode,archiveLanes:String(width),archiveHandles:'8192',
    archiveBinding:digest(JSON.stringify([mode,variant,width,8192,dotdo,primitives,bundle,
      ...Object.keys(hashes).sort().map(k=>[k,hashes[k]])]))}
  const stats:ArchiveStats={lanes:width,handles:8192,attempts:3,completed:3,empty:1,failures:0,timeouts:0,
    cancelled:0,rejected:0,incomplete:0,inlineCompleted:0,parallelCompleted:3,hashBarriers:3,statBarriers:3,
    files:4,bytes:48,perLane:totals(2),peakReserved:8192,peakQueue:1,
    poolStarts:1,poolRestarts:0,totalMs:3,maxMs:1,queueMs:0,listMs:1,hashMs:1,statMs:1,
    processCpuMicros:2,peakRssBytes:1000}
  const report:Parameters<typeof archiveVerifier>[1]={id,variant,revision,rate:2,seconds:30,cuts:3,
    startedAt:new Date(wall).toISOString(),transport:'local',evidenceBytes:4096,
    inventory:{mono:0,stats},observerProcessCpuMicros:{user:2,system:1},
    fixed:{format:'local',version:3,intervalMs:1000,owners:1,projectors:1,maxOffered:100000,maxCalls:500000,
      maxArchiveBytes:512<<20,maxEvidenceBytes:1<<30,maxFileBytes:16<<20,maxInflight:256,recoveryHours:24,
      ramp:[1,2,5,10,20,50,100,200,500,1000],maxClockDriftMs:10},
    meters:{calls:100,archiveBytes:48,maxInFlight:1,segmentReads:0,segmentReadBytes:0,polls:4,jointPolls:1,
      journalPolls:1,repairAttempts:3,archiveLists:5,sessions:3,receiptPolls:2,watchdogPolls:0,
      hints:2,mergedHints:0,status:4,maxAuditDelayMs:1810}}
  const sweep=(at:number,ordinal:number)=>{
    const n=ordinal>1?1:0
    const scans:ArchiveScan[]=ordinal?[{ordinal,startUTC:wall+at,endUTC:wall+at+1,startPerfMs:at,
      endPerfMs:at+1,elapsedMs:1,files:2*n,bytes:24*n,ok:true,perLane:totals(n)}]:[]
    return {decision:wall+at,completed:wall+at+2,scans}
  }
  return {report,stats,warm:sweep(5,1),fast:sweep(1000,0),joint:sweep(1850,2),drain:sweep(30060,3)}
}

test('archive profiles reject ambiguous widths',()=>{
  assert.throws(()=>laneVariant('lanes4',2),/width/)
  assert.throws(()=>laneVariant('lanes',4),/width/)
  assert.throws(()=>laneVariant('lanes-only',4),/width/)
  assert.equal(laneVariant('lanes4',1),'checkpoint-lanes1')
})

for(const width of [2,4] as const) test('archive accounting rejects omitted, stale and diluted evidence, lanes='+width,t=>{
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  db.exec('CREATE TABLE objects(hash TEXT,bytes INTEGER,seen REAL)')
  const save=db.prepare('INSERT INTO objects VALUES(?,?,?)')
  save.run('4'.repeat(64),11,wall+1400)
  save.run('8'.repeat(64),13,wall+1500)
  type Input=ReturnType<typeof fixture>
  const verify=({report,warm,fast,joint,drain}:Input)=>{
    const referee=archiveVerifier(db,report,{bindScan:(at,utc)=>assert.equal(at,utc)})!
    const start=wall+50
    referee.verify(warm,wall,start,start,false,'warmup')
    referee.verify(fast,wall+999,wall+1003,start,false,'poll')
    referee.verify(joint,wall+1849,wall+1853,start,false,'poll')
    referee.captured(wall+1900)
    referee.verify(drain,wall+30050,wall+30065,wall+1849,false,'drain')
    return referee.finish()
  }
  assert.equal(verify(fixture(width)).completed,3)
  const corrupt:[(v:Input)=>void,RegExp][]=[
    [v=>v.stats.lanes=1,/archive_mode/],
    [v=>v.stats.statBarriers--,/archive_barriers/],
    [v=>v.stats.inlineCompleted++,/archive_barriers/],
    [v=>v.stats.peakReserved++,/archive_budget/],
    [v=>v.stats.peakQueue++,/archive_budget/],
    [v=>v.stats.poolStarts=0,/archive_budget/],
    [v=>v.stats.perLane[0].bytes++,/archive_groups/],
    [v=>v.joint.scans[0].perLane.reverse(),/archive_files/],
    [v=>v.joint.scans[0].elapsedMs=25000,/archive_deadline/],
    [v=>v.joint.scans[0].endUTC+=11,/archive_timing/],
    [v=>v.joint.scans.length=0,/archive_cadence/],
    [v=>v.joint.decision--,/archive_cadence/],
    [v=>v.report.meters.archiveBytes=(512<<20)+1,/archive_limits/],
    [v=>v.report.fixed.maxCalls++,/archive_limits/],
    [v=>Object.assign(v.report.revision,{archiveLane:digest('stale')}),/archive_binding/]
  ]
  for(const [change,reason] of corrupt) {
    const v=fixture(width)
    change(v)
    assert.throws(()=>verify(v),reason)
  }
})
