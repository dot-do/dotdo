import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { analyze, blockDelta } from './cost.ts'

const evidence=(file:string)=>JSON.parse(readFileSync(
  new URL('../../../poc/mutation-parquet/handoff/evidence/'+file+'.json',import.meta.url),'utf8'))
const control=()=>evidence('pilot-1797523076691')

test('C1 preserves the rejection, billable-unit sensitivity and incomplete meter boundary',()=>{
  const result=analyze(control())
  assert('envelope' in result)
  assert.equal(result.rejected,true)
  assert.equal(result.observed.screen?.verified,20)
  assert.equal(result.observed.screen?.p99Ms,62038)
  assert.equal(result.observed.screen?.sql?.writes,166)
  assert.equal(result.observed.screen?.sql?.reads,736)
  assert.equal(result.observed.screen?.projectionReads,16)
  assert.equal(result.observed.screen?.projectionPutAttempts,16)
  assert.equal(result.observed.screen?.syncAttempts,21)
  assert.equal(result.observed.sink?.decodedBytes,42605)
  assert.equal(result.observed.sink?.duplicates,17)
  assert.equal(result.observed.httpRetries,0)
  assert.equal(result.observed.screen?.retries,2)
  assert.equal(result.prices.lines.find(x=>x.meter==='r2B')?.quantity,89)
  assert.equal(result.prices.lines.find(x=>x.meter==='r2A')?.quantity,17)
  assert.equal(result.prices.lines.find(x=>x.meter==='workerCpuMs')?.quantity,null)
  assert.equal(result.prices.conditionalSubtotalUSD,.00029925835)
  assert.equal(result.conditionalDuration.activeEntireWindowGBSeconds,56.435712)
  assert.equal(result.declaredEstimateUSD,result.envelope.pilotRateUSD)
  assert.equal(result.publicationTradeoff?.minimumControlUSDFor10xWithTheseWrites,.00166)
  assert.equal(result.publicationTradeoff?.deliveryOnlyBreakEvenBytesPerPrivatePutGet,162000)
  assert.equal(result.publicationTradeoff?.bothPipelineDimensionsBreakEvenBytesPerPrivatePutGet,69429)
  assert.equal(result.envelope.grossUSD,.38838)
  assert.equal(result.envelope.roundedMetersOnlyUSD.eachAtAllowance,18.726)
  assert.equal(result.prices.invoiceUSD,null)
  assert.equal(result.prices.allInUSD,null)
  assert.equal(result.prices.scoreEligible,false)
})

test('scoped meter values supersede proxies, missing values stay unknown and labels remain private',()=>{
  const report=control()
  const input={started:report.started,source:'private-query-file',usage:{
    sqlWrites:177,doGBSeconds:.5,workerCpuMs:null,r2B:60,queueOps:0}}
  const out=analyze(report,input)
  assert.equal(out.prices.lines.find(x=>x.meter==='sqlWrites')?.quantity,177)
  assert.equal(out.prices.lines.find(x=>x.meter==='workerCpuMs')?.basis,'unknown')
  assert.equal(out.prices.lines.find(x=>x.meter==='queueOps')?.quantity,0)
  assert.equal(out.prices.lines.find(x=>x.meter==='doGBSeconds')?.grossUSD,.00000625)
  assert.equal(out.prices.scopedSubtotalUSD,.00020485)
  assert(out.caveats.some(t=>t.includes('below application proxies')))
  assert(!JSON.stringify(out).includes('private-query-file'))
  assert.throws(()=>analyze(report,{...input,started:'wrong'}),/window/)
  assert.throws(()=>analyze(report,{...input,inventorySHA256:'0'.repeat(64)}),/inventory/)
  for (const usage of [{usd:1},{workerCpuMs:-1},{r2A:NaN},{r2B:'20'},{sqlWrites:Infinity}])
    assert.throws(()=>analyze(report,{...input,usage}))
})

test('DO and R2 rounding is applied after allowance, once at account level',()=>{
  assert.equal(blockDelta('doGBSeconds',0,400000),0)
  assert.equal(blockDelta('doGBSeconds',0,400001),12.5)
  assert.equal(blockDelta('doGBSeconds',900000,100),0)
  assert.equal(blockDelta('doGBSeconds',1400000,.001),12.5)
  assert.equal(blockDelta('r2A',1_000_000,1_000_001),9)
  assert.equal(blockDelta('r2B',10_000_001,1),0)
  assert.equal(blockDelta('r2GBMonths',10,.001),.015)
  assert.throws(()=>blockDelta('sqlReads',0,-1))
})

test('incomplete SQL continuity and missing old counters cannot turn into zero',()=>{
  const report=control()
  const screen=report.events.find((event:{stage:string})=>event.stage==='bounded screen').details
  screen.sql.complete=false
  const out=analyze(report)
  assert.equal(out.prices.lines.find(x=>x.meter==='sqlWrites')?.quantity,null)
  screen.result.finalProof.duplicates=3
  assert.throws(()=>analyze(report),/occurrence/)
  const first=analyze(evidence('pilot-1797521637566'))
  assert('envelope' in first)
  assert.equal(first.observed.httpRetries,null)
  assert.equal(first.conditionalSubtotalPerMillionVerifiedUSD,null)
})

test('P6 includes the whole independent sink but earns no throughput denominator',()=>{
  const p6=analyze(evidence('pilot-1797522537434'))
  assert('envelope' in p6)
  assert.equal(p6.teardownVerified,true)
  assert.equal(p6.observed.requests,111)
  assert.equal(p6.observed.controlRequests,182)
  assert.equal(p6.observed.sink?.positions,8)
  assert.equal(p6.observed.sink?.duplicates,2)
  assert.equal(p6.observed.sink?.decodedBytes,8470)
  assert.equal(p6.prices.conditionalSubtotalUSD,.0000730129)
  assert.equal(p6.conditionalSubtotalPerMillionVerifiedUSD,null)
})

test('A1 charges the scan minimum once per successful query, preserving the older attempted-query estimate',()=>{
  const report=evidence('analytics-69b2b658b3b793842a63d81d')
  const a1=analyze(report)
  assert('conditionalSqlAndPipelineUSD' in a1)
  assert.equal(a1.observed.sqlAttempts,19)
  assert.equal(a1.observed.failed,7)
  assert.equal(a1.observed.scannedBytes,71848)
  assert.equal(a1.observed.successBytesWithMinimum,120_000_000)
  assert.equal(a1.conditionalSqlAndPipelineUSD,.0003018959)
  assert.equal(a1.priorEstimateUSD,.0004768959)
  assert.equal(a1.prices.conditionalSubtotalUSD,.0003033959)
  assert.equal(a1.prices.scoreEligible,false)
  assert.throws(()=>analyze(report,{started:report.started,source:'bad',usage:{jsonSinkGB:10}}))
})

test('sealed segment bytes are never priced as the uncompressed JSON notice',()=>{
  const report=control()
  report.scenario='sealed'
  const screen=report.events.find((event:{stage:string})=>event.stage==='bounded screen').details
  const n={sha:'a'.repeat(64),count:37,bytes:42605}
  screen.result.noticeProof=[{bytes:155,notices:[n]}]
  screen.result.finalProof.files[0].bytes=n.bytes
  const out=analyze(report)
  assert('envelope' in out)
  assert.equal(out.observed.sink?.decodedBytes,null)
  assert.equal(out.observed.sink?.sinkBytes,155)
  assert.equal(out.observed.sink?.privateBytesWithRepetitions,42605)
  const wrapped=JSON.stringify({payload:JSON.stringify(n,Object.keys(n).sort())})+'\n'
  assert.equal(out.prices.lines.find(l=>l.meter==='jsonSinkGB')?.quantity,Buffer.byteLength(wrapped)/1e9)
})
