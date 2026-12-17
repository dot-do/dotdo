import {bundleWorker} from '../src/local.ts'
import {spawnSync} from 'node:child_process'
import {readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {gunzipSync} from 'node:zlib'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import type {ProjectionMeter} from '../src/projection/model.ts'
import type {runTrial} from './driver.ts'

type Point=Awaited<ReturnType<typeof runTrial>>&{
  revision:{driver:string,bundle:string,dotdo:string,primitives:string},publications:ProjectionMeter[],
  storage:Record<string,number>
}
export function summarize(file:string) {
  const bytes=readFileSync(file)
  const r:Point=JSON.parse(gunzipSync(bytes).toString())
  const lanes=new Set(r.publications.flatMap(p=>p.partitions.map(i=>i.worker)))
  const io=r.publications.flatMap(p=>[p.coordinator,...p.partitions])
  return {id:r.id,digest:createHash('sha256').update(bytes).digest('hex'),revision:r.revision,
    owners:r.fixed.owners,projectors:r.fixed.projectors,lanes:lanes.size,hash:r.workloadHash,startedAt:r.startedAt,
    verified:r.verified,offered:r.offered,pass:r.pass,exact:r.exact,p99:r.p99Ms,pending:r.oldestPendingMs,
    verifiedRate:Number(r.ratesIncludingVerification.verified.toFixed(3)),warmup:r.warmupMs,drain:r.drainMs,
    publish:r.publications.length,compactions:r.meters.successfulCompactions,
    misses:r.meters.missedTicks,puts:io.reduce((n,m)=>n+m.putAttempts,0),publicationReads:io.reduce((n,m)=>n+m.reads,0),
    projectionWriteBytes:io.reduce((n,m)=>n+m.putBytes,0),queryBytes:r.meters.queryBytes,queryReads:r.meters.queryReads,
    storage:r.storage,failures:r.failures.slice(0,3)}
}

if (import.meta.main) {
  assert.deepEqual(process.argv.slice(2),['--local'])
  const source=await bundleWorker(true)
  const frozen=createHash('sha256').update(source).digest('hex')
  const plan={frozen,rate:50,seconds:6,interval:250,ownerCounts:[1,10,100],projectorCounts:[1,4,16],
    arms:['control','checkpoint'],replicates:1,mode:'local admission only',scored:false}
  const runs:ReturnType<typeof summarize>[]=[]
  const destination=join(tmpdir(),'dotdo-matrix-'+Date.now()+'.json')
  const save=(flag:string)=>writeFileSync(destination,JSON.stringify({plan,runs},null,2)+'\n',{mode:0o600,flag})
  save('wx')
  console.log(destination)
  let swap=false
  for(const owners of plan.ownerCounts) for (const projectors of plan.projectorCounts) {
    const arms=swap ? [...plan.arms].reverse() : plan.arms
    swap=!swap
    const pair=[]
    for (const variant of arms) {
      const result=spawnSync(process.execPath,['local.ts','--frozen',frozen,'--owners',String(owners),'--projectors',String(projectors),
        '--variant',variant,'--rate',String(plan.rate),'--seconds',String(plan.seconds),'--interval',String(plan.interval)],
        {cwd:import.meta.dirname,input:source,timeout:90000,encoding:'utf8'})
      if (!result.stdout.trim()) throw result.error || Error(result.stderr.slice(-500))
      const {file}=JSON.parse(result.stdout.trim().split('\n').at(-1)!)
      const r=summarize(file)
      runs.push(r)
      pair.push(r)
      save('w')
      console.log(r.id,r.pass,r.verified,r.verifiedRate,r.p99,r.misses,r.failures.map(f=>f.message))
      if (!r.exact) throw Error('rejected on correctness or incomplete verification')
    }
    assert.equal(pair[0].hash,pair[1].hash)
    assert.equal(pair[0].revision.driver,pair[1].revision.driver)
    assert.equal(pair[0].revision.bundle,pair[1].revision.bundle)
  }
}
