import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { digest } from '../shared.mjs'
import { raw,rawBytes,reference,width } from './notice-worker.mjs'

const receipt=JSON.parse(await readFile(new URL(process.argv[2]??'notice-verified.json',import.meta.url)))
const {arms,cleanup,result}=receipt
assert(receipt.ok && cleanup.workerAbsent && cleanup.pipelinesAbsent && cleanup.streamsAbsent && cleanup.bucketAbsent)
assert.equal(cleanup.outputsAbsent,receipt.files.length)
assert.equal(receipt.files.reduce((n,f)=>n+f.records,0),result.rows+result.notices)
assert.deepEqual(result,{complete:true,verified:96000,notices:12,rows:48000})
const quantile=(values,q)=>values.toSorted((a,b)=>a-b)[Math.ceil(q*values.length)-1]
const p50=values=>quantile(values,.5)
const rates={}
for(const mode of ['raw','ref']){
  const trials=arms.filter(a=>a.mode===mode)
  let bytes=0, tagged=0
  for(const arm of trials) {
    const batch=arm.jobs.flatMap(j=>j.batches)
    assert.deepEqual(batch.map(b=>b.start).sort((a,b)=>a-b),[0,4000,8000,12000,16000,20000])
    for(const b of batch) {
      const full=rawBytes(raw(b.start,b.sentMs))
      assert.equal(full.length,width*701)
      const tag=receipt.run+'-'+mode+'-'+arm.wave
      if(mode==='ref'){
        assert.equal(await digest(full),b.hash)
        bytes+=JSON.stringify(reference(tag+'-'+b.start+'.jsonl',b.hash,b.sentMs,b.start)).length+1
      }else bytes+=full.length
      tagged+=(',"tag":"'+tag+'"').length*(mode==='ref'?1:width)
    }
  }
  const batches=trials.flatMap(t=>t.jobs.flatMap(j=>j.batches))
  const ms=trials.reduce((sum,a)=>sum+a.elapsedMs,0)
  assert.equal(batches.length,12)
  if(receipt.sizes){
    assert.equal(bytes,receipt.sizes[mode])
    assert.equal(bytes+tagged,receipt.sizes[mode+'Tagged'])
  }
  rates[mode]={ndjson:bytes,tagged:bytes+tagged,perSec:Math.round(48000000/ms),trialRates:trials.map(a=>a.rate),
    sendMs:p50(batches.map(b=>b.sendMs)),throughResponseMs:p50(batches.map(b=>b.totalMs)),
    putMs:mode==='ref'?p50(batches.map(b=>b.putMs)):null,
    fileLagMs:p50(batches.map(b=>b.fileLagMs))}
}
// USD per million archived changes, beyond allowances, at equal input/output NDJSON
// volume. One incremental private R2 PUT and one GET per object. Sink costs shared
// across records, other uses of storage and common invocation cost excluded.
const bytesPerNotice=rates.ref.ndjson/12
const pipeline=bytes=>bytes/1000*.07
const baseline=pipeline(701)
const compact=pipeline(404.2)
function estimate(n,days,extraCpuMs) {
  const transport=pipeline(bytesPerNotice/n)
  const operations=(4.5+.36)/n
  const storage=701/1000*.015*days/30
  const cpu=extraCpuMs*.02/n
  const total=transport+operations+storage+cpu
  return {n,days,extraCpuMs,transport,operations,storage,cpu,total,vsRaw:baseline/total,vsCompact:compact/total}
}
const cases=[100,500,1500,4000].flatMap(n=>[estimate(n,0,0),estimate(n,1,25),estimate(n,30,25)])
console.log(JSON.stringify({rates,taggedRatio:rates.raw.tagged/rates.ref.tagged,
  byteRatio:rates.raw.ndjson/rates.ref.ndjson,baseline,compact,cases},
  (_,v)=>typeof v==='number'?+v.toFixed(8):v,2))
