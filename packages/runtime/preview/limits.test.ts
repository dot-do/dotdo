import assert from 'node:assert/strict'
import {test} from 'node:test'
import {admission,guard,transient} from './limits.ts'

test('retry only ambiguous platform failures while preserving the original response',async()=>{
  for (const [status,text,expected] of [[500,'preview: internal error; reference = redacted',true],
    [503,'preview: Network connection lost',true],[500,'preview: Durable Object is overloaded',false],
    [500,'preview: internal error in a user command',false],[403,'preview: internal error',false],
    [429,'preview: internal error',false],[409,'preview: conflict',false]] as const) {
    const res=new Response(text,{status})
    assert.equal(await transient(res),expected)
    assert.equal(await res.text(),text)
  }
  const html=(status:number)=>new Response('',{status,headers:{'content-type':'text/html'}})
  assert(await transient(html(502)))
  assert(!await transient(html(429)))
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
