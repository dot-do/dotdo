import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync,readdirSync } from 'node:fs'
import { recommend } from '../placement/index.mjs'
import { fixture } from '../placement/demo.mjs'

const reports = readdirSync(import.meta.dirname)
  .filter(file => /^(local|live)-\d+\.json$/.test(file))
  .map(file => JSON.parse(readFileSync(new URL(file,import.meta.url))))
const live = reports.find(r=>r.live && r.ok)

test('all hosted attempts verified teardown and only complete runs have matching cuts',()=>{
  assert(live)
  for(const r of reports) {
    if(r.live){
      assert.equal(r.cleanup.workerAbsent,true)
      assert.equal(r.cleanup.classesAbsent,true)
      assert.equal(r.cleanup.unauthorizedStatus,403)
      assert(r.cleanup.requests<=60)
    }
    if(!r.ok){assert(r.failure);continue}
    assert.deepEqual(r.final,live.final)
    assert.deepEqual(r.directory.map(h=>h.status),['fenced','fenced','current'])
    assert.equal(new Set(r.directory.map(h=>h.physicalHash)).size,3)
    assert.equal(r.directory[0].namespaceHash,r.directory[2].namespaceHash)
    assert.equal(r.moves[1].initial.hash,r.afterRestart.hash)
    for(const transfer of r.moves) {
      assert.equal(transfer.initial.changes+transfer.tail,transfer.cut.changes)
      assert.equal(transfer.cut.hash,r.directory[transfer.from-1].checksum)
      assert.equal(transfer.duplicates,2)
      assert(transfer.oldOwnerReadAndWriteRejected)
    }
    if(r.live) {
      assert.equal(r.placement.colo,r.placement.anchor)
      assert.equal(r.placement.colo,r.directory[2].observed)
    }
  }
})

test('replay a synthetic cost profile against observed owner epochs without promoting any route',()=>{
  const id=JSON.stringify(live.scope)
  const reviews=[]
  let previous
  for(let epoch=1;epoch<=11;epoch++){
    const i=epoch>=11?2:epoch>=4?1:0
    const route=live.directory[i]
    const r=recommend({...fixture(epoch<=4?'sql':'tiny'),id,epoch,current:route.provider,
      lastMove:[null,4,11][i],previous})
    previous=r.state
    assert.notEqual(r.recommendation,'blocked')
    if(r.recommendation.startsWith('review-'))reviews.push([epoch,route.epoch,r.recommendation])
  }
  assert.deepEqual(reviews,[[3,1,'review-self'],[10,2,'review-managed']])
})
