import assert from 'node:assert/strict'
import {test} from 'node:test'
import {mixed,verifyOverlap} from './mixed.ts'

function transcript() {
  const phases=['fork','conflict','lost-reply','restore-fence','source-gap','rollback','revoked','regranted']
  const hot=phases.map((_,i)=>({due:i*1000,offered:i*1000+1,sent:i*1000+2,ack:i*1000+3,
    verified:i*1000+10,seq:String(i+1),digest:String(i).repeat(64)}))
  const cuts=hot.map((w,i)=>({fast:i+1,slow:1,observed:w.verified,proof:'a'.repeat(64),tail:0,
    commit:'b'.repeat(63)+i}))
  const witnesses=phases.map((phase,i)=>({phase,seq:i+1,covered:i+1,entered:hot[i].due,
    verified:hot[i].verified+1,commit:cuts[i].commit,digest:hot[i].digest}))
  return {hot,cuts,witnesses}
}

test('fault overlap requires a new offer, a matching receipt and a covering verified cut',()=>{
  verifyOverlap(transcript())
  for (const change of [
    (s:ReturnType<typeof transcript>)=>s.witnesses.splice(2,1),
    (s:ReturnType<typeof transcript>)=>s.witnesses[0].entered++,
    (s:ReturnType<typeof transcript>)=>s.witnesses[3].digest='0'.repeat(64),
    (s:ReturnType<typeof transcript>)=>s.cuts[4].fast--,
    (s:ReturnType<typeof transcript>)=>s.cuts[5].observed+=1000,
    (s:ReturnType<typeof transcript>)=>s.hot[6].verified+=12000,
  ]) {
    const modified=transcript()
    change(modified)
    assert.throws(()=>verifyOverlap(modified))
  }
})

test('refuse unbounded runs before starting a local Worker',async()=>{
  for (const seconds of [1,20.5,3601,Infinity]) await assert.rejects(mixed(seconds))
})
