// A short, local v3 screen. The immediate control uses the same journal,
// overlap, shard count and sessions as the delayed arm. Never run a hosted arm.
import assert from 'node:assert/strict'
import {execFileSync,spawnSync} from 'node:child_process'
import {readFileSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import {sha256} from 'digital-objects/durable-contract'
import {bundleWorker} from '../src/local.ts'
import {auditWindow} from './audit-window.ts'
import {publications} from './receipt-pairs.ts'
import type {Result} from './sustained.ts'

const here=import.meta.dirname
const rates=[2,20,50,100]
const seconds=12
const variants=[0,20] as const
type Delay=typeof variants[number]
const version=(delay:Delay)=>'checkpoint-one-session-receipt-journal-overlap-coalesce'+delay
const git=(path:string)=>execFileSync('git',['-C',path,'rev-parse','HEAD'],{cwd:here,encoding:'utf8'}).trim()
const hash=(file:string)=>sha256(readFileSync(join(here,file),'utf8'))
const files=()=>({driver:hash('driver.ts'),sustained:hash('sustained.ts'),window:hash('window.ts'),
  client:hash('../src/client.ts'),trigger:hash('../src/trigger.ts'),audit:hash('audit-window.ts'),
  local:hash('../src/local.ts'),archive:hash('../src/archive.ts'),decode:hash('../src/decode.ts'),
  inventory:hash('../src/archive-inventory.ts'),telemetry:hash('../src/telemetry-model.ts'),
  ramp:hash('receipt-ramp.ts'),meters:hash('receipt-pairs.ts')})

async function ramp(until:number) {
  const campaign='coalescing-'+Date.now()
  const path=join(tmpdir(),campaign+'.json')
  const source=await bundleWorker(true)
  const code=files()
  const worker=sha256(source)
  const plan={campaign,seconds,rates,variants,until,intervalMs:1000,scored:false,
    frozen:{dotdo:git('../../..'),primitives:git('../../../../primitives.org.ai'),worker,...code},
    repeat:'Reverse the first passing pair above 2/s where 20 ms reduces p99, read count and PUT attempts.',
    stop:'Retire each delay after its first rejection. Stop if code changes or the remaining time is insufficient.'}
  const runs:unknown[]=[]
  const retired=new Set<Delay>()
  let workload:string|undefined
  let repeated=false
  const save=(flag:'wx'|'w')=>writeFileSync(path,JSON.stringify({plan,runs},null,2)+'\n',{flag,mode:0o600,flush:true})
  save('wx')
  console.log(path)

  async function run(rate:number,delay:Delay,repeat:boolean) {
    assert.deepEqual(files(),code,'measurement code changed')
    const variant=version(delay)
    const child=spawnSync(process.execPath,['window.ts','--campaign',campaign,'--seconds',String(seconds),
      '--rate',String(rate),'--interval','1000','--frozen',worker,'--shards','1','--session',
      '--receipt','--journal','--overlap','--coalesce',String(delay)],
      {cwd:here,input:source,encoding:'utf8',timeout:35_000})
    const dir=child.stdout?.split(' {')[0].trim()
    assert(!child.error && dir && dirname(dir)===tmpdir() &&
      dir.startsWith(join(tmpdir(),'dotdo-window-'+variant+'-')),'missing trial or child timeout')
    const id=dir.slice(join(tmpdir(),'dotdo-window-').length,-7)
    assert(id.startsWith(variant+'-1-1-'+rate+'-'+seconds+'-') && /-[0-9]{13}$/.test(id))
    const audit=await auditWindow(dir)
    assert.deepEqual(files(),code,'measurement code changed')
    const base={rate,coalesceMs:delay,repeat,variant,id}
    if (!('resultSha256' in audit) || !audit.exact || !('observedVerifiedPerSecond' in audit)) {
      runs.push({...base,audit,pass:false})
      retired.add(delay)
      save('w')
      console.log({rate,delay,status:audit.status,problem:'problem' in audit?audit.problem:undefined})
      return
    }
    const result:Result & {http:{requests:number},sql:{ownerSql?:{rowsWritten:number},registrySql?:{rowsWritten:number}}}=
      JSON.parse(readFileSync(join(dir,'result.json'),'utf8'))
    assert.equal(result.campaignId,campaign)
    assert.equal(result.variant,variant)
    assert.equal(result.id,id)
    assert.equal(result.fixed.version,3)
    assert.equal(audit.bundleSha256,worker)
    assert.equal(audit.driverSha256,code.driver)
    assert.equal(audit.sustainedSha256,code.sustained)
    assert.equal(audit.offeredRate,rate)
    assert.equal(audit.seconds,seconds)
    assert.equal(audit.sessionCuts,audit.cuts)
    assert.equal(child.status,audit.pass?0:1)
    workload??=audit.workloadHash
    assert.equal(audit.workloadHash,workload)
    const {meters:m,sql,http}=result
    const publication=publications(dir)
    const reads=publication.reads+m.queryReads
    const row={...base,pass:audit.pass,failures:audit.failures,verified:audit.verified,workload,
      dbSha256:audit.evidenceSha256,resultSha256:audit.resultSha256,recovered:audit.resumedUnderLoad,
      p50Ms:result.timings.commitToQuery.p50,p95Ms:result.timings.commitToQuery.p95,p99Ms:audit.p99Ms,
      oldestPendingMs:audit.oldestPendingMs,maxAuditDelayMs:m.maxAuditDelayMs,elapsedMs:audit.elapsedMs,
      cuts:audit.cuts,compactions:audit.maintenance,hints:m.hints,merged:m.mergedHints,
      receiptPolls:m.receiptPolls,watchdogPolls:m.watchdogPolls,missed:m.missedTicks,
      attempts:audit.attempts,httpAttempts:http.requests,status:m.status,historyPages:m.historyPages,
      archiveReads:m.archiveReads,archiveLists:m.archiveLists,archiveBytes:m.archiveBytes,duplicates:m.duplicates,
      ownerWrites:sql.ownerSql?.rowsWritten??null,registryWrites:sql.registrySql?.rowsWritten??null,
      publication,queryReads:m.queryReads,queryBytes:m.queryBytes,reads}
    runs.push(row)
    if (!row.pass) retired.add(delay)
    save('w')
    console.log(JSON.stringify({rate,delay,repeat,pass:row.pass,failures:row.failures,
      p95:row.p95Ms,p99:row.p99Ms,pending:row.oldestPendingMs,cuts:row.cuts,reads,puts:publication.putAttempts}))
    return row
  }

  for (const [level,rate] of rates.entries()) {
    const order=level%2?[...variants].reverse():[...variants]
    const pair=new Map<Delay,NonNullable<Awaited<ReturnType<typeof run>>>>()
    for (const delay of order) {
      if (retired.has(delay)) continue
      if (until-Date.now()<45_000) return
      const trial=await run(rate,delay,false)
      if (trial?.pass) pair.set(delay,trial)
    }
    if (retired.size===variants.length) break
    const fast=pair.get(0),batch=pair.get(20)
    if (!repeated && rate>2 && fast && batch && batch.p99Ms!<fast.p99Ms! && batch.reads<fast.reads &&
      batch.publication.putAttempts<fast.publication.putAttempts && until-Date.now()>=90_000) {
      repeated=true
      for (const delay of order.reverse()) {
        if (until-Date.now()<45_000) return
        await run(rate,delay,true)
      }
    }
  }
}

if (import.meta.main) {
  const [mode,stop]=process.argv.slice(2)
  const until=Date.parse(stop)
  assert(process.argv.length===4 && mode==='--local' && stop.endsWith('Z') && until>Date.now()+45_000,
    'usage: node bench/receipt-ramp.ts --local <future UTC cutoff ending in Z>')
  await ramp(until)
}
