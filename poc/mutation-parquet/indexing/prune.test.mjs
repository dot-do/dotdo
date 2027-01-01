import assert from 'node:assert/strict'
import test from 'node:test'
import { annotate } from './prune.mjs'
import { fixture, measure } from './run.mjs'
import { backlinks, querySnapshot } from '../reverse.mjs'
import { digest } from '../shared.mjs'

const delta = pin => pin.rels[0].deltas[0]
const q = {target:'schema.org.ai/Dataset',verb:'type',coalesce:true}

test('both edge directions stop before exceeding one physical range budget', async () => {
  const { query, pins: [pin] } = await fixture(1)
  // Each direction fits on its own. Reuse the fixture to simulate 33 base/delta pairs.
  const snapshot = { ...pin, reverseEdges: false, rels: Array(33).fill(pin.rels[0]) }
  const files = query()
  await assert.rejects(querySnapshot({ ns: pin.ns, table: 'rels', snapshot }, { files }), /budget/)
  assert.equal(files.stats.ranges, 256)
})

test('sparse, dense, absence and base lookup agree with independent source replay', async () => {
  const {cases:[sparse,miss,dense,base]} = await measure()
  assert.deepEqual([sparse.rows, miss.rows, dense.rows, base.rows], [96,0,192,97])
  assert.deepEqual([sparse.control.ranges, sparse.filtered.ranges, miss.filtered.ranges], [97,3,1])
  assert.equal(dense.ratios.ranges,1)
  assert.equal(base.ratios.ranges,1)
})

test('unknown, missing, altered and swapped hints cause exact fallback including a tombstone', async () => {
  const {query,pins,plain,sources}=await fixture(5)
  const expected = await backlinks(query(),{...q,sources},plain)
  const part = delta(pins[0])
  const copy = part.hint
  for(const value of [undefined, [2,'',''], [1,'',copy[2]], [1,'xyz',copy[2]],delta(pins[4]).hint]) {
    part.hint=value
    const run=query()
    assert.deepEqual((await backlinks(run,{...q,sources},pins)).rows,expected.rows)
    assert.equal(run.stats.ranges,3)
  }
  part.hint=copy
})

test('an extra fingerprint costs a read without adding a result',async()=>{
  const {query,pins,plain,sources}=await fixture(5)
  const part=delta(pins[4])
  const fingerprint=(await digest(JSON.stringify(['https://schema.org.ai/Dataset','type']))).slice(0,8)
  const list = part.hint[1]+fingerprint
  part.hint=[1,list,await digest(JSON.stringify([1,part.name,part.rows,list]))]
  const run=query()
  const got=await backlinks(run,{...q,sources},pins)
  assert.deepEqual(got.rows,(await backlinks(query(),{...q,sources},plain)).rows)
  assert.equal(run.stats.ranges,4)
})

test('mismatched coverage reads full scope, restricted scope never leaks, missing candidate fails', async () => {
  const {query,pins,plain,objects,sources}=await fixture(5)
  const name='reverse/current.json'
  const holder=objects.get(name)
  const root=JSON.parse(holder.value)
  root.coverage[JSON.stringify([sources[2],'main'])][0]=['compacted.parquet']
  holder.value=JSON.stringify(root)
  const allowed=sources.slice(0,3)
  const scoped={...q,sources:allowed}
  const snapshot=pins.slice(0,3)
  const got=await backlinks(query(),scoped,snapshot)
  assert.equal(got.stats.indexedScopes,2)
  assert.equal(got.stats.pendingFiles,4)
  assert.equal(got.rows.length,3)
  assert(got.rows.every(row=>allowed.includes(row.ns)))
  assert.deepEqual(got.rows,(await backlinks(query(),scoped,plain.slice(0,3))).rows)
  await assert.rejects(backlinks(query(),scoped,pins),/wrong snapshot scope/)
  objects.delete(delta(pins[0]).name)
  await assert.rejects(backlinks(query(),scoped,snapshot),/missing/)
})

test('a wide delta omits the hint and incomplete batches fail', async () => {
  const part={rows:65}
  const rows=Array.from({length:65},(_,i)=>({dir:'out',ref:'schema.org.ai/'+i,verb:'type'}))
  assert.equal(await annotate(part,rows),part)
  await assert.rejects(annotate(part,rows.slice(1)),/wrong batch/)
})
