// A deliberately fixed one-owner trial. Only the architecture changes.
// Launch each arm in a new process so a previous file cache or isolate
// cannot satisfy reads. A screen contains three alternating pairs.
import assert from 'node:assert/strict'
import {spawnSync,execFileSync} from 'node:child_process'
import {readFileSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,dirname} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {pathToFileURL} from 'node:url'
import {sha256} from 'digital-objects/durable-contract'
import {bundleWorker} from '../src/local.ts'
import {auditWindow} from './audit-window.ts'
import type {ProjectionMeter} from '../src/projection/model.ts'

export function publications(dir:string) {
  const file=pathToFileURL(join(dir,'evidence.sqlite'))
  const db=new DatabaseSync(file.href+'?immutable=1&mode=ro',{readOnly:true})
  try {
    db.exec('PRAGMA trusted_schema=OFF;PRAGMA query_only=ON')
    const counters={publications:0,dispatches:0,reads:0,putAttempts:0,putBytes:0}
    for(const event of db.prepare("SELECT value FROM events WHERE kind='projection'").iterate()){
      const meter=JSON.parse(String(event.value)) as ProjectionMeter
      counters.publications++
      counters.dispatches+=meter.dispatches
      for (const io of [meter.coordinator,...meter.partitions]) {
        counters.reads+=io.reads
        counters.putAttempts+=io.putAttempts
        counters.putBytes+=io.putBytes
      }
    }
    assert(Object.values(counters).every(n=>Number.isSafeInteger(n)&&n>=0))
    return counters
  } finally { db.close() }
}

if(import.meta.main) {
  const [mode,duration,offered,diagnostic]=process.argv.slice(2)
  const diagnostics=diagnostic==='--diagnostics'
  assert(process.argv.length===(diagnostics?6:5) && mode==='--local' && /^(30|120|3600)$/.test(duration) && /^(1|2)$/.test(offered))
  const seconds=Number(duration)
  const campaign='receipt-'+Date.now()
  const archiveHandles=Number(process.env.DOTDO_ARCHIVE_HANDLES??0)
  assert(Number.isInteger(archiveHandles) && archiveHandles>=0 && archiveHandles<=8192)
  const filename=join(tmpdir(),campaign+'.json')
  const source=await bundleWorker(true)
  const here=import.meta.dirname
  const git=(path:string)=>execFileSync('git',['-C',path,'rev-parse','HEAD'],{cwd:here,encoding:'utf8'}).trim()
  const hash=(file:string)=>sha256(readFileSync(join(here,file),'utf8'))
  const fingerprint=()=>({driver:hash('driver.ts'),sustained:hash('sustained.ts'),runner:hash('window.ts'),
    client:hash('../src/client.ts'),trigger:hash('../src/trigger.ts'),audit:hash('audit-window.ts'),
    archive:hash('../src/archive-inventory.ts'),local:hash('../src/local.ts'),pair:hash('receipt-pairs.ts'),
    witness:hash('stall-witness.ts'),service:hash('../src/archive.ts')})
  const frozen={dotdo:git('../../..'),primitives:git('../../../../primitives.org.ai'),worker:sha256(source),...fingerprint()}
  const runs:unknown[]=[]
  const pairs=seconds===30 ? 3 : 1
  const plan={campaign,seconds,diagnostics,rate:Number(offered),intervalMs:1000,pairs,frozen,archiveHandles,node:process.version,scored:false,
    description:'Local workerd, one owner and projector, alternating isolated roots. Full publication, retries and strict replay. Unpriced.'}
  const save=(flag:string)=>writeFileSync(filename,JSON.stringify({plan,runs},null,2)+'\n',{flag,mode:0o600,flush:true})
  save('wx')
  console.log(filename)
  let workload:string|undefined
  for (let i=0;i<pairs;i++) for(const candidate of i%2?[true,false]:[false,true]) {
    const options=candidate?['--receipt','--journal','--shards','1','--session','--overlap']:[]
    if(diagnostics) options.push('--diagnostics')
    const current=fingerprint()
    for(const k of Object.keys(current) as (keyof typeof current)[]) assert.equal(current[k],frozen[k],'measurement code changed')
    const child=spawnSync(process.execPath,['window.ts','--campaign',campaign,'--seconds',duration,
      '--rate',offered,'--frozen',frozen.worker,...options],
      {cwd:here,input:source,encoding:'utf8',timeout:(seconds+540)*1000})
    const dir=child.stdout.split(' {')[0].trim()
    if(child.error || !dir || dirname(dir)!==tmpdir()) throw Error('missing trial directory')
    console.log(dir)
    const audit=await auditWindow(dir)
    if (!('resultSha256' in audit) || !audit.exact || !('observedVerifiedPerSecond' in audit)) {
      runs.push({pair:i+1,candidate,audit})
      save('w')
      throw Error('trial rejected by independent verifier')
    }
    const result=JSON.parse(readFileSync(join(dir,'result.json'),'utf8'))
    assert.equal(result.campaignId,campaign)
    if(diagnostics) {
      assert.equal(result.revision.stallWitness,frozen.witness)
      assert(result.stalls && !result.scored)
    }
    assert.equal(audit.bundleSha256,frozen.worker)
    assert.equal(audit.driverSha256,frozen.driver)
    assert.equal(audit.sustainedSha256,frozen.sustained)
    workload??=audit.workloadHash
    assert.equal(audit.workloadHash,workload)
    assert.equal(audit.offeredRate,plan.rate)
    assert.equal(audit.seconds,seconds)
    assert.equal(result.variant,candidate?'checkpoint-one-session-receipt-journal-overlap':'checkpoint')
    const {id,meters:m,sql,http}=result
    const stats={pair:i+1,candidate,id,accepted:audit.accepted,verified:audit.verified,pass:audit.pass,
      failures:audit.failures,backlog:audit.backlogStable,p50Ms:audit.timings.commitToQuery.p50,
      p95Ms:audit.timings.commitToQuery.p95,p99Ms:audit.p99Ms,oldestPendingMs:audit.oldestPendingMs,
      elapsedMs:audit.elapsedMs,verifiedPerSecond:audit.observedVerifiedPerSecond,recovered:audit.resumedUnderLoad,
      cuts:audit.cuts,sessionCuts:audit.sessionCuts,compactions:audit.maintenance,attempts:audit.attempts,
      queryReads:m.queryReads,queryBytes:m.queryBytes,httpAttempts:http.requests,maxAuditDelayMs:m.maxAuditDelayMs,
      ownerWrites:sql.ownerSql?.rowsWritten??null,registryWrites:sql.registrySql?.rowsWritten??null,
      publication:publications(dir),dbSha256:audit.evidenceSha256,resultSha256:audit.resultSha256,workload}
    runs.push(stats)
    save('w')
    console.log({id,p50Ms:stats.p50Ms,p95Ms:stats.p95Ms,p99Ms:stats.p99Ms,pass:audit.pass,reads:m.queryReads})
    assert.equal(child.status,audit.pass?0:1)
  }
}
