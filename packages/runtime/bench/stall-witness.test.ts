import assert from 'node:assert/strict'
import {test} from 'node:test'
import {correlateGaps,startStallWitness,type StallPhase} from './stall-witness.ts'

test('a synchronous half-second wait is observed before immediate shutdown',async()=>{
  const witness=await startStallWitness()
  try {
    const gate=new Int32Array(new SharedArrayBuffer(4))
    const end=witness.begin('capture')
    const result=witness.span('driver',()=>Atomics.wait(gate,0,0,500))
    end()
    assert.equal(result,'timed-out')
    const report=await witness.close()
    assert.equal(report,await witness.close())
    assert.equal(report.unfinished,0)
    assert(report.phases.driver!.maxMs>=490)
    assert(report.phases.capture!.maxMs>=report.phases.driver!.maxMs)
    assert(report.main.maxGapMs>=report.phases.driver!.maxMs)
    const gap=report.main.gaps.top[0]
    assert(gap.ms>=490 && gap.end.perfMs-gap.start.perfMs===gap.ms)
    assert(Number.isSafeInteger(gap.start.utc) && Number.isSafeInteger(gap.end.utc))
    // The peer normally stays responsive, but on a shared machine a second
    // simultaneous gap is real evidence. Exercise both cases deterministically below.
    assert(report.peer.ticks>0 && report.correlation.complete)
    assert(report.correlation.mainOnly.count+report.correlation.mixed.count>=1)
    if(!report.peer.gaps.count) {
      assert(report.peer.ticks>=5)
      assert(report.correlation.mainOnly.maxMs>=490)
      assert.equal(report.correlation.mixed.count,0)
    }
  } finally { await witness.close() }
})

type Trace=Parameters<typeof correlateGaps>[0]
function trace(...ranges:[number,number][]):Trace {
  const at=(perfMs:number)=>({perfMs,utc:10000+perfMs})
  const intervals=ranges.map(([a,b])=>({start:at(a),end:at(b),ms:b-a}))
  const maxMs=Math.max(0,...intervals.map(i=>i.ms))
  return {intervals,summary:{start:at(0),end:at(5000),ticks:80,maxGapMs:maxMs,
    gaps:{count:ranges.length,totalMs:intervals.reduce((n,v)=>n+v.ms,0),maxMs,top:intervals}}}
}

test('only simultaneous missed deadlines count as mixed and truncated traces cannot clear the peer',()=>{
  const main=trace([100,600],[1000,1600],[1700,1900])
  const peer=trace([565,710],[950,1500],[1800,2200])
  const c=correlateGaps(main,peer)
  assert.equal(c.complete,true)
  assert.deepEqual(c.mixed.top.map(v=>[v.start.perfMs,v.end.perfMs,v.ms]),[[1000,1500,500],[1800,1900,100]])
  assert.equal(c.mainOnly.count,1)
  assert.equal(c.mainOnly.top[0].start.perfMs,100)
  peer.summary.gaps.count++
  const capped=correlateGaps(main,peer)
  assert.equal(capped.complete,false)
  assert.equal(capped.mainOnly.count,0)
  assert.equal(capped.mixed.count,2)
})

test('bounded numeric intervals preserve errors without retaining application data',async()=>{
  const w=await startStallWitness()
  const secret='private-application-value'
  try {
    const error=Error(secret)
    assert.throws(()=>w.span('receipt',()=>{throw error}),e=>e===error)
    assert.throws(()=>w.begin(secret as StallPhase),/^Error: stall_phase$/)
    for(let i=0;i<500;i++) assert.equal(w.span('arrival',()=>secret),secret)
    const done=w.begin('history')
    done()
    assert.throws(done,/stall_interval/)
    w.begin('retry') // deliberate missing end
    const report=await w.close()
    assert.equal(report.unfinished,1)
    assert.throws(()=>w.begin('capture'),/stall_phase/)
    const {arrival,receipt}=report.phases
    assert.equal(receipt?.count,1)
    assert.equal(arrival?.count,500)
    assert.equal(arrival!.top.length,report.keep)
    assert.equal(arrival!.maxMs,arrival!.top[0].ms)
    assert(arrival!.top.every(({ms},index,a)=>ms>=0 && (!index || a[index-1].ms>=ms)))
    assert(!JSON.stringify(report).includes(secret))
    const validate=(value:unknown):void=>{
      if(typeof value==='boolean')return
      if(value && typeof value==='object'){Object.values(value).forEach(validate);return}
      assert(Number.isFinite(value))
    }
    validate(report)
  } finally { await w.close() }
})
