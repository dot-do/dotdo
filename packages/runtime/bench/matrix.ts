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
  storage:Record<string,number>,counts:{attempts:number,bytes:number,errors:number,peakClientRSS:number}
}
// Attribute phases to acknowledged, independently audited positions. A
// count of 1,000 alone cannot prove every owner went through all five.
type PhaseSample=Pick<Point['samples'][number],'index'|'commitRowMs'|'queryMs'|'sinkObservedMs'> &
  {receipt?:{owner:string,key:string,result:unknown}}
export function coverage(r:{fixed:Pick<Point['fixed'],'owners'|'slots'|'phases'>,samples:PhaseSample[],
  exact:boolean,verified:number}) {
  const {owners,slots,phases}=r.fixed
  assert.equal(slots,Math.max(4,owners*2))
  assert.deepEqual(phases,['create','update','unlink','relink','delete'])
  const seen=new Set<number>()
  const exercised=phases.map(()=>new Set<number>())
  const counts=phases.map(()=>Array(owners).fill(0) as number[])
  const ids=new Map<number,string>()
  for(const {index,receipt,commitRowMs,queryMs,sinkObservedMs} of r.samples) {
    assert(Number.isSafeInteger(index) && index>=0 && index<r.samples.length && !seen.has(index))
    seen.add(index)
    if(!receipt || !commitRowMs || !queryMs || !sinkObservedMs) continue
    assert.equal(receipt.owner,'writer-'+index%owners)
    assert.equal(receipt.key,'bench-'+String(index).padStart(6,'0'))
    const slot=index%slots
    const result=receipt.result
    assert(result && typeof result==='object' && 'id' in result && typeof result.id==='string')
    const id=result.id
    assert.deepEqual(result,{id,type:'Post'})
    if(ids.has(slot)) assert.equal(id,ids.get(slot))
    ids.set(slot,id)
    const phase=Math.floor(index/slots)%phases.length
    exercised[phase].add(slot)
    counts[phase][index%owners]++
  }
  assert.equal(new Set(ids.values()).size,ids.size)
  const phasesByOwner=Object.fromEntries(phases.map((name,i)=>[name,{
    positions:counts[i].reduce((a,b)=>a+b,0),min:Math.min(...counts[i]),max:Math.max(...counts[i])}]))
  if(r.exact) assert.equal(counts.flat().reduce((a,b)=>a+b,0),r.verified)
  return {slots:ids.size,phasesByOwner,complete:r.exact && ids.size===slots &&
    exercised.every(set=>set.size===slots) && counts.every(a=>a.every(n=>n>=slots/owners))}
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
    coverage:coverage(r),rates:r.ratesIncludingVerification,latency:r.timings.commitToQuery,
    client:r.counts,reads:r.pointBytes,footerBytes:r.meters.footerBytes,
    storage:r.storage,failures:r.failures.slice(0,3)}
}

if (import.meta.main) {
  const complete=process.argv[3]==='--complete'
  assert.deepEqual(process.argv.slice(2),complete?['--local','--complete']:['--local'])
  const source=await bundleWorker(true)
  const frozen=createHash('sha256').update(source).digest('hex')
  const plan={frozen,rate:50,seconds:complete?20:6,interval:250,ownerCounts:[1,10,100],projectorCounts:[1,4,16],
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
      if (complete) assert(r.coverage.complete && r.verified===1000,'missing per-owner phase')
    }
    assert.equal(pair[0].hash,pair[1].hash)
    assert.equal(pair[0].revision.driver,pair[1].revision.driver)
    assert.equal(pair[0].revision.bundle,pair[1].revision.bundle)
  }
}
