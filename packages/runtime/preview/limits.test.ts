import assert from 'node:assert/strict'
import {test} from 'node:test'
import {admission,controllerPlan,guard,transient,validHourlyCalls} from './limits.ts'

test('hourly admission grows only the inventory and controller envelopes',()=>{
  assert.deepEqual(controllerPlan(120),{requests:720,total:1400,rolls:125})
  assert.deepEqual(controllerPlan(3600),{requests:1200,total:1880,rolls:400})
  const short=admission(120),hour=admission(3600)
  assert.equal(short.limits.controllerRequests,720)
  assert(!('maxRolls' in short.limits) && !('controllerTotalRequests' in short.limits))
  assert.equal(hour.limits.maxRolls,400)
  assert.equal(hour.limits.controllerRequestsPerFiveMinutes,1100)
  assert.equal(hour.limits.controllerTotalRequests,1880)
  assert.equal(hour.limits.cpuMs,1000)
  assert(Math.abs(hour.estimatedUSD-.734054)<1e-10)
  assert(Math.abs(short.estimatedUSD-.149630)<1e-10)
  assert.throws(()=>controllerPlan(900))
  const early=Array(1100).fill(1)
  assert(validHourlyCalls(early,1100,1,4000000))
  assert(!validHourlyCalls([...early,300001],1101,1,4000000))
  assert(validHourlyCalls([...early,300002],1101,1,4000000))
  assert(!validHourlyCalls([2,1],2,1,4000000))
  assert(!validHourlyCalls(Array.from({length:1201},(_,i)=>1+i*1000),1201,1,4000000))
})

test('retry only ambiguous platform failures while preserving the original response',async()=>{
  for (const [status,text,expected] of [[500,'preview: internal error; reference = redacted',true],
    [503,'preview: Network connection lost',true],[500,'preview: Durable Object is overloaded',false],
    [500,'preview: internal error in a user command',false],[403,'preview: internal error',false],
    [429,'preview: internal error',false],[409,'preview: conflict',false],
    [409,'preview: internal error; reference = redacted',true],
    [409,'preview: Network connection lost',true],
    [409,'preview: Durable Object is overloaded',false],
    [503,'preview: internal error; object overloaded',false]] as const) {
    const res=new Response(text,{status})
    assert.equal(await transient(res),expected)
    assert.equal(await res.text(),text)
  }
  const html=(status:number)=>new Response('',{status,headers:{'content-type':'text/html'}})
  assert(await transient(html(502)))
  assert(!await transient(html(429)))
  for (const text of ['overloaded','rate limited','Too Many Requests','exceeded CPU limit','quota'])
    assert(!await transient(new Response(text,{status:503,headers:{'content-type':'text/html'}})))
})

test('single-roster admission and streaming guard enforce the predeclared limits',()=>{
  for (const seconds of [120,3600]) {
    const {limits,estimatedUSD}=admission(seconds)
    assert(estimatedUSD>0 && estimatedUSD<1)
    const counts={requests:limits.clientRequests,mutations:limits.attemptedMutations,bytes:limits.requestBytes,queryReads:limits.queryReads}
    guard(limits,counts,100,99)
    assert.throws(()=>guard(limits,counts,100,100),/budget/)
    for (const name of Object.keys(counts) as (keyof typeof counts)[]) {
      for (const value of [counts[name]+1,-1,NaN]) assert.throws(()=>guard(limits,{...counts,[name]:value},100,99),/budget/)
    }
  }
  for(const invalid of [1,7200,-3600,NaN,900]) assert.throws(()=>admission(invalid))
})
