import {after, before, test} from 'node:test'
import assert from 'node:assert/strict'
import {check} from '../../src/account/restore.ts'
import {journal} from './journal.ts'
import {account, at, no, start, used} from './start.ts'

let dev:Awaited<ReturnType<typeof start>>
before(async()=>{ dev=await start() })
after(()=>dev.close())
const load=async(name:string,charges:number,open:number)=>{
  const where={...at,account:name}, rows=journal(where,charges,open)
  for (let i=0;i<rows.length;i+=1000) {
    assert.equal((await dev.send('import',where,{epoch:2,rows:rows.slice(i,i+1000),results:[]})).ok,true)
  }
  // The original holds nothing, so the copy must be named.
  const {seq,digest}=rows.at(-1)!
  assert.equal((await dev.send('move',where,{epoch:1,expect:{epoch:1,seq,digest}})).ok,true)
  return {...account(dev.send,where),where,entries:rows.length}
}

test('an account holds at most 1,000 reservations at once, and expired ones do not count',async()=>{
  await dev.clock(Date.now())
  const a=await load('cap',0,999)
  assert.equal((await a.reserve('last','a')).ok,true)
  assert.deepEqual(await a.reserve('more','a'),no('too_many_open'))
  assert.equal((await a.reserve('last','a')).replayed,true)
  assert.deepEqual((({openHolds,holds})=>[openHolds,holds.length])(await a.read()),[1000,1000])
  assert.equal((await a.commit('last','a')).ok,true)
  assert.equal((await a.reserve('more','a')).ok,true)
  assert.deepEqual(used(await a.read()),['1','1000'])
  const counted=async()=>(await dev.objectIn(2,a.where,'sql','SELECT count(*) AS n FROM account_counted'))[0].n
  assert.equal(await counted(),1000)
  await dev.clock(Date.now()+2*3_600_000)
  // A refusal takes the expired holds out of the totals for good, so the next one has no work left.
  assert.deepEqual(await a.reserve('much','a','9999999999'),no('over_limit'))
  assert.equal(await counted(),0)
  assert.deepEqual(used(await a.read()),['1','0'])
  assert.equal((await a.reserve('now','a')).ok,true)
  assert.deepEqual(await a.commit('open_5','a'),no('hold_expired'))
  assert.equal((await check(dev.send,a.where,2)).equal,true)
  await dev.clock(Date.now())
})

test('totals are recounted after a build that does not keep them',async t=>{
  const a=await load('recount',3,5)
  const sql=(q:string)=>dev.objectIn(2,a.where,'sql',q)
  // What an older build leaves behind: a journal entry and a hold, and totals that know neither.
  await sql('DELETE FROM account_held')
  await sql('DELETE FROM account_counted')
  assert.deepEqual((await check(dev.send,a.where,2)).problem,'held')
  await sql("UPDATE account_meta SET value='1:0' WHERE key='counted'")
  const body={id:'x',attempt:'a',grant:'key_1',operation:'lookup',anyOf:[[{meter:'nothing',amount:'1'}]],ttlMs:1,requestHash:'0'.repeat(64)}
  assert.deepEqual(await dev.send('reserve',a.where,body),no('no_meter'))
  // Restart the object. Its next start counts again.
  const res=await dev.post('/v1/setMeter',JSON.stringify({at:a.where,body:{id:'limit',meter:'spend',period:'none',limit:'9'}}),{'x-fault':'before-commit'})
  assert.equal(res.status,503)
  assert.equal((await dev.send('setMeter',a.where,{id:'limit',meter:'spend',period:'none',limit:'9'})).ok,true)
  assert.deepEqual(await a.reserve('two','a','2'),no('over_limit'))
  assert.equal((await a.reserve('one','a','1')).ok,true)
  assert.equal((await check(dev.send,a.where,2)).equal,true)
})

test('a check runs in bounded steps beside live changes, survives a restart and finds each kind of damage',async()=>{
  const a=await load('check',1500,10)
  const step=()=>dev.objectIn(2,a.where,'check',a.where,2)
  let last=0, steps=0, answer
  while (!(answer=await step()).done) {
    const seq=Number(answer.through.split(':')[1])
    if (answer.through.startsWith('1:')) { assert.ok(seq-last<=250); last=seq }
    if (++steps===5) assert.equal((await dev.post('/v1/setMeter',JSON.stringify({at:a.where,body:{id:'f',meter:'x',period:'none',limit:'9'}}),{'x-fault':'after-commit'})).status,503)
    if (steps%3===0) {
      await a.reserve('live'+steps,'a')
      await a.commit('live'+steps,'a')
    }
    assert.ok(steps<100)
  }
  assert.equal(answer.equal,true,answer.problem)
  assert.ok(steps>20)
  const sql=(q:string)=>dev.objectIn(2,a.where,'sql',q)
  assert.deepEqual(await sql("SELECT name FROM sqlite_master WHERE name LIKE 'check%'"),[])
  const broken=async(damage:string,repair:string,problem:string)=>{
    await sql(damage)
    const found=await check(dev.send,a.where,2)
    assert.deepEqual([found.equal,found.problem],[false,problem],damage)
    await sql(repair)
    assert.equal((await check(dev.send,a.where,2)).equal,true,repair)
  }
  await broken("UPDATE account_usage SET used=used+1","UPDATE account_usage SET used=CAST(used-1 AS TEXT)",'usage')
  await broken("UPDATE account_attempts SET state='released' WHERE id='open_3'","UPDATE account_attempts SET state='held' WHERE id='open_3'",'attempts')
  await broken("UPDATE account_held SET amount='1'","UPDATE account_held SET amount='10'",'held')
  // An entry without any effect on the balances is missed by nobody else.
  await a.meter('y','1')
  await a.meter('y','1')
  await a.meter('z','1')
  const [{pos,version}]=await sql("SELECT pos,version FROM owner_versions ORDER BY pos DESC LIMIT 1 OFFSET 1")
  await sql(`DELETE FROM owner_versions WHERE pos='${pos}'`)
  await sql(`DELETE FROM account_actions WHERE id='${JSON.parse(JSON.parse(version).data).id}'`)
  const gap=await check(dev.send,a.where,2)
  assert.deepEqual([gap.equal,gap.problem],[false,'journal'])
})
