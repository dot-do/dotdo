import assert from 'node:assert/strict'
import {test} from 'node:test'
import {admission,guard} from './limits.ts'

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
