import assert from 'node:assert/strict'
import test from 'node:test'
import {coverage} from './matrix.ts'

function example(owners:number,n:number) {
  const slots=Math.max(4,2*owners)
  const fixed={owners,slots,phases:['create','update','unlink','relink','delete']}
  return {fixed,exact:true,verified:n,samples:Array.from({length:n},(_,index)=>({
    index,commitRowMs:1,queryMs:2,sinkObservedMs:3,receipt:{key:'bench-'+String(index).padStart(6,'0'),
      owner:'writer-'+index%owners,result:{type:'Post',id:'post-'+index%slots}}
  }))}
}

test('full matrix includes create through delete at every owner and slot',()=>{
  const short=coverage(example(100,300))
  assert(!short.complete)
  assert.equal(short.phasesByOwner.create.min,2)
  assert.equal(short.phasesByOwner.update.max,1)
  assert.equal(short.phasesByOwner.unlink.positions,0)
  for(const owners of [1,10,100]) {
    const full=coverage(example(owners,1000))
    assert(full.complete)
    for(const count of Object.values(full.phasesByOwner))
      assert.deepEqual(count,{positions:200,min:200/owners,max:200/owners})
  }
})

test('missing delivery, wrong identity, repeated offers and unmatched slots fail coverage',()=>{
  const change=(edit:(fixture:ReturnType<typeof example>)=>void)=>{
    const data=example(100,1000)
    edit(data)
    assert.throws(()=>coverage(data))
  }
  change(r=>r.samples[37].receipt.owner='writer-99')
  change(r=>r.samples[111].index=3)
  change(r=>r.samples[999].receipt.result.id='post-0')
  change(r=>r.samples[456].sinkObservedMs=0)
  const incomplete=example(100,1000)
  incomplete.exact=false
  assert(!coverage(incomplete).complete)
})
