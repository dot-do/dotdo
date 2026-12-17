import { test } from 'node:test'
import assert from 'node:assert/strict'
import { gzipSync } from 'node:zlib'
import { digest } from '../shared.mjs'
import { audit,decode,scoped } from './notice-proof.mjs'
import { raw, rawBytes, reference, width } from './notice-worker.mjs'

const run='test', sentMs=1797515000000, start=0
const rows=raw(start,sentMs)
const data=Buffer.from(rawBytes(rows))
const hash=await digest(data)
const batch={sentMs,start,hash,rows:width}
const tag='test-ref-0'
const ref={...reference(tag+'-0.jsonl',hash,sentMs,start),tag}
const arm=mode=>({mode,wave:0,jobs:[{tag:run+'-'+mode+'-0',batches:[{...batch}]}]})
test('notice audit matches all raw or referenced changes even with reordered sink rows',async()=>{
  const proof=audit([arm('raw'),arm('ref')],run)
  const group=decode(gzipSync(JSON.stringify([ref,...rows.map(r=>({...r,tag:'test-raw-0'})).reverse()])))
  await proof.accept(group,sentMs+100,key=>{assert.equal(key,ref.obj);return data})
  assert.deepEqual(proof.result(),{complete:true,verified:8000,notices:1,rows:4000})
  await assert.rejects(proof.accept([ref],sentMs,()=>data),/duplicate/)
})
test('reject mixed provenance, changed keys, incomplete or corrupt logs before acknowledging',async()=>{
  assert(!scoped([ref,{...ref,tag:'different-ref-0'}],run))
  assert(!scoped([],run))
  const proof=audit([arm('ref')],run)
  await assert.rejects(proof.accept([{...ref,obj:'elsewhere'}],sentMs,()=>data),/mismatch/)
  await assert.rejects(proof.accept([ref],sentMs,()=>data.subarray(0,-1)),/digest/)
  assert.equal(proof.result().complete,false)
})
