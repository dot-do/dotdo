import assert from 'node:assert/strict'
import {test} from 'node:test'
import {runSparse} from './sparse.ts'

test('sparse admission refuses extra namespaces',async()=>{
  await assert.rejects(runSparse(9 as 8),/fixed local admission/)
})

test('grants and pinned hot targets survive lag, compaction and a cold restart', {timeout:90000}, async()=>{
  const result=await runSparse(2)
  assert.equal(result.spaces,6)
  assert.equal(result.empty,2)
  assert.equal(result.hidden,2)
  assert.equal(result.mutations,24)
  assert.equal(result.archive.unique,24)
  assert.equal(result.rejected,17)
  assert.equal(result.observations.length,8)
  for (const sample of result.observations) {
    assert.equal(sample.queries,14)
    // The narrow grant omits the two empty scopes. Both grants have two active scopes.
    assert.equal(sample.documents,6)
    assert.equal(sample.heads,sample.scopes+2)
    assert.equal(sample.deleted,sample.stage==='original'?0:2)
    assert.equal(sample.hot,sample.stage==='original'?6:3)
    assert.equal(sample.rows[1],2)
    assert.equal(sample.rows[2]+sample.rows[3],6-sample.deleted)
    assert.equal(sample.rows[7],2)
    for (const {session,separate} of [sample.targeted,sample.scans]) {
      assert(session.reads>0 && session.reads<separate.reads)
      assert(session.bytes>0 && session.bytes<separate.bytes)
    }
  }
})
