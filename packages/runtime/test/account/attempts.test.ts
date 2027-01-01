import {after, before, test} from 'node:test'
import assert from 'node:assert/strict'
import {check} from '../../src/account/restore.ts'
import {account, at, no, start, used} from './start.ts'

let dev:Awaited<ReturnType<typeof start>>
before(async()=>{ dev=await start() })
after(()=>dev.close())
const open=async(name:string,limit='10')=>{
  const where={...at,account:name}, a=account(dev.send,where)
  await a.grant()
  await a.grant('key_2')
  await a.meter('spend',limit)
  return {...a,where}
}
const tally=(answers:any[])=>{
  const counts:Record<string,number>={}
  for (const a of answers) counts[a.ok ? a.replayed ? 'replayed' : 'new' : a.reason]=(counts[a.ok ? a.replayed ? 'replayed' : 'new' : a.reason] ?? 0)+1
  return counts
}
const kill=async(where:object,call:string,body:object,fault:string)=>{
  const res=await dev.post('/v1/'+call,JSON.stringify({at:where,body}),{'x-fault':fault})
  assert.equal(res.status,503,await res.text())
}

test('fifty racers for the last unit give one hold',async()=>{
  const a=await open('race','1')
  const answers=await Promise.all(Array.from({length:50},(_,i)=>a.reserve('r'+i,'a')))
  assert.deepEqual(tally(answers),{new:1,over_limit:49})
  assert.deepEqual(used(await a.read()),['0','1'])
  assert.equal((await a.journal()).length,4)
})

test('fifty tries of one action give one hold, then one charge',async()=>{
  const a=await open('same')
  assert.deepEqual(tally(await Promise.all(Array.from({length:50},()=>a.reserve('r','a')))),{new:1,replayed:49})
  assert.deepEqual(tally(await Promise.all(Array.from({length:50},(_,i)=>a.reserve('r','b'+i)))),{in_progress:50})
  // The same try may name other alternatives, or another valid key.
  assert.deepEqual((await a.reserve('r','a','7',{grant:'key_2',ttlMs:5})).lines,[{meter:'spend',amount:'1'}])
  const commits=await Promise.all(Array.from({length:50},()=>a.commit('r','a','1',{result:'answer'})))
  assert.deepEqual(tally(commits),{new:1,replayed:49})
  assert.equal(new Set(commits.map(c=>JSON.stringify(c.receipt))).size,1)
  assert.deepEqual(used(await a.read()),['1','0'])
})

test('fifty first tries of one action with different attempts give one hold',async()=>{
  const a=await open('first')
  const answers=await Promise.all(Array.from({length:50},(_,i)=>a.reserve('r','a'+i)))
  assert.deepEqual(tally(answers),{new:1,in_progress:49})
  for (const x of answers) if (!x.ok) assert.ok(x.retryAfterMs>0 && x.retryAfterMs<=60_000)
  assert.deepEqual(used(await a.read()),['0','1'])
})

test('a released action can be tried again, and the old attempt stays ended',async()=>{
  const a=await open('again')
  await a.reserve('r','a','3')
  const released=await a.release('r','a')
  assert.deepEqual(await a.reserve('r','a'),no('already_released'))
  const second=await a.reserve('r','b','4')
  assert.deepEqual([second.replayed,second.lines],[false,[{meter:'spend',amount:'4'}]])
  assert.deepEqual(await a.commit('r','a','3'),no('already_released'))
  assert.deepEqual(await a.commit('r','b','5'),no('over_hold'))
  await a.commit('r','b','4',{result:'answer'})
  assert.deepEqual(await a.commit('r','a','3'),no('already_released'))
  assert.deepEqual(await a.release('r','a'),{...released,replayed:true})
  assert.deepEqual(await a.release('r','b'),no('already_committed'))
  for (const attempt of ['a','b','c']) assert.equal((await a.reserve('r',attempt)).result,'answer')
  assert.deepEqual(used(await a.read()),['4','0'])
})

test('a revoke ends work in flight, and a second key retries it',async()=>{
  const a=await open('revoked')
  await a.reserve('done','a')
  const done=await a.commit('done','a','1',{result:'answer'})
  await a.reserve('back','a')
  const back=await a.release('back','a')
  await a.reserve('r','a','2')
  await a.revoke()
  assert.deepEqual(used(await a.read()),['1','0'])
  assert.deepEqual(await a.commit('r','a','2'),no('grant_revoked'))
  // The revoked key gets nothing, not even an earlier result.
  for (const [id,attempt] of [['r','a'],['r','b'],['done','a'],['new','a']]) {
    assert.deepEqual(await a.reserve(id,attempt),no('grant_revoked'))
  }
  // Exact commits and releases carry no key, and still replay.
  assert.deepEqual(await a.commit('done','a'),{...done,replayed:true})
  assert.deepEqual(await a.release('back','a'),{...back,replayed:true})
  const other={grant:'key_2'}
  assert.equal((await a.reserve('done','z','1',other)).result,'answer')
  assert.deepEqual(await a.reserve('r','a','2',other),no('grant_revoked'))
  assert.equal((await a.reserve('r','b','2',other)).replayed,false)
  assert.deepEqual(await a.commit('r','a','2'),no('grant_revoked'))
  assert.equal((await a.commit('r','b','2')).receipt.grant,'key_2')
  assert.deepEqual(await a.grant(),no('grant_revoked'))
  // A revoke that arrives before its grant still wins.
  await a.revoke('late')
  assert.deepEqual(await a.grant('late'),no('grant_revoked'))
  assert.deepEqual(used(await a.read()),['3','0'])
})

test('a revoke racing commits never leaves a charge without a receipt',async()=>{
  const a=await open('inflight','50')
  await Promise.all(Array.from({length:20},(_,i)=>a.reserve('r'+i,'a')))
  const [,...commits]=await Promise.all([a.revoke(),...Array.from({length:20},(_,i)=>a.commit('r'+i,'a'))])
  const counts=tally(commits)
  assert.equal((counts.new ?? 0)+(counts.grant_revoked ?? 0),20)
  assert.deepEqual(used(await a.read()),[String(counts.new ?? 0),'0'])
})

test('killed after the commit and before the reply, a retry finds the charge and the result',async()=>{
  const a=await open('killed')
  const body={id:'r',attempt:'a',grant:'key_1',operation:'lookup',anyOf:[[{meter:'spend',amount:'1'}]],ttlMs:60_000,requestHash:'0'.repeat(64)}
  await kill(a.where,'reserve',body,'before-commit')
  assert.deepEqual(used(await a.read()),['0','0'])
  await kill(a.where,'reserve',body,'after-commit')
  assert.deepEqual(used(await a.read()),['0','1'])
  assert.equal((await dev.send('reserve',a.where,body)).replayed,true)
  const {createHash}=await import('node:crypto')
  const commit={id:'r',attempt:'a',lines:[{meter:'spend',amount:'1'}],result:'found',resultHash:createHash('sha256').update('found').digest('hex')}
  await kill(a.where,'commit',commit,'before-commit')
  assert.deepEqual(used(await a.read()),['0','1'])
  await kill(a.where,'commit',commit,'after-commit')
  const done=await dev.send('commit',a.where,commit)
  assert.equal(done.replayed,true)
  const again=await dev.send('reserve',a.where,{...body,attempt:'new process'})
  assert.deepEqual([again.state,again.result,again.commit],['committed','found',done.receipt])
  assert.deepEqual(used(await a.read()),['1','0'])
  assert.equal((await a.journal()).length,5)
  assert.equal((await check(dev.send,a.where,1)).equal,true)
})

test('without FAULT_TEST the fault header is refused',async t=>{
  const safe=await start({faults:false})
  t.after(()=>safe.close())
  const body=JSON.stringify({at,body:{id:'x',grant:'g'}})
  assert.equal((await safe.post('/v1/revokeGrant',body,{'x-fault':'after-commit'})).status,400)
  assert.equal((await safe.post('/v1/revokeGrant',body)).status,200)
})
