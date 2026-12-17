import {test} from 'node:test'
import assert from 'node:assert/strict'
import {ownedOrphans} from './orphans.ts'

test('multipart recovery only accepts a unique bounded in-window inbox inventory',()=>{
  const base={Key:'inbox/123-abc.json.gz',UploadId:'ABC_def9.=',Initiated:'2026-12-17T17:24:11.481000+00:00'}
  const at=Date.parse(base.Initiated)
  const check=(rows:typeof base[])=>ownedOrphans(rows,at-1000,at+1000)
  assert.deepEqual(check([base]),[base])
  assert.deepEqual(check([]),[])
  for(const Key of ['heads/x.json','inbox/../../file.json','inbox/more/x.json','inbox/abc','inbox/x.json.gz/']) {
    assert.throws(()=>check([{...base,Key}]))
  }
  for(const UploadId of ['-x','', 'abc%00','x'.repeat(1025)]) assert.throws(()=>check([{...base,UploadId}]))
  for(const Initiated of ['unknown',new Date(at-1001).toISOString(),new Date(at+1001).toISOString()]) {
    assert.throws(()=>check([{...base,Initiated}]))
  }
  assert.throws(()=>check([base,{...base,UploadId:'different'}]))
  assert.throws(()=>check([base,{...base,Key:'inbox/other.json'}]))
  assert.throws(()=>check(Array.from({length:9},(_,i)=>({...base,Key:'inbox/'+i+'.json',UploadId:'u'+i}))))
})
