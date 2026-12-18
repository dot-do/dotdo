import assert from 'node:assert/strict'
import {test} from 'node:test'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {connect} from '../../src/client.ts'
import {posters,start} from '../start.ts'

test('an expanding restore must refuse before fencing the only healthy writer',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dd-restore-size-'))
  const dev=await start(dir)
  t.after(async()=>{await dev.close();await rm(dir,{recursive:true,force:true})})
  const client=connect(dev.url,dev.admin)
  const owner=posters.owners[0]
  const current=client.owner(posters,owner)
  const input=(n:number,size:number)=>({
    type:'Entry',id:'one',event:'set',act:String(n),key:String(n),step:0,
    data:'{}',content:'x'.repeat(size),
  })
  // Four small enough writes plus a calibrated fifth. Only one document
  // survives the fold. The archived JSON fits, even with array delimiters.
  const limit=2<<20, size=400<<10
  for (let i=1;i<=4;i++) await current.mutate(input(i,size))
  const rows=await current.history()
  const bytes=(value:unknown)=>Buffer.byteLength(JSON.stringify(value))
  const overhead=bytes(rows[0])-size+1
  const remaining=limit-bytes(rows)-overhead-256
  assert(remaining>0 && remaining<500<<10)
  const receipt=await current.mutate(input(5,remaining))
  const source=await current.history('0',1000)
  assert.equal(source.length,5)
  const original=bytes(source)
  assert(original<=limit && original>limit-300)
  // New action and session identifiers alone consume >600 extra bytes.
  // The replacement would be too large for a full recovery archive.
  const pin=await client.sync(posters)
  const expected=pin.heads[0]
  assert.equal(expected.digest,receipt.digest)
  await assert.rejects(client.restore(posters,{owner,commit:pin.commit,expected}),/restore_budget/)
  const [record]=await client.inventory(posters) as {active:boolean,restore?:unknown,retired:unknown[]}[]
  assert(record.active && !record.restore && record.retired.length===0)
  assert.deepEqual((await current.status()).committed,expected)
  assert.equal((await current.get('Entry','one'))?.digest,receipt.digest)
  const next=await current.mutate({...input(6,1),expectedHead:expected})
  assert.equal(next.obj,expected.obj)
  assert.equal(next.gen,expected.gen)
  assert.equal(next.seq,'6')
})
