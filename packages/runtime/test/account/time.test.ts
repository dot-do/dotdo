import {after, before, test} from 'node:test'
import assert from 'node:assert/strict'
import {startOf} from '../../src/account/ledger.ts'
import {check, restore} from '../../src/account/restore.ts'
import {account, at, no, start, used} from './start.ts'

let dev:Awaited<ReturnType<typeof start>>
before(async()=>{ dev=await start() })
after(()=>dev.close())
const open=async(name:string,now:string,limit='10',rest:object={})=>{
  await dev.clock(now)
  const where={...at,account:name}, a=account(dev.send,where)
  await a.grant()
  await a.meter('spend',limit,rest)
  return {...a,where}
}
const minute=60_000

test('periods start on the UTC calendar or at the original anchor',()=>{
  const ms=(text:string)=>Date.parse(text)
  const now=ms('2028-03-15T13:45:10.123Z')
  assert.equal(startOf('none',null,now),'')
  assert.equal(startOf('hour',null,now),'2028-03-15T13:00:00.000Z')
  assert.equal(startOf('day',null,now),'2028-03-15T00:00:00.000Z')
  assert.equal(startOf('month',null,now),'2028-03-01T00:00:00.000Z')
  const starts=(from:string,...times:string[])=>times.map(t=>startOf('month',ms(from),ms(t)))
  assert.deepEqual(starts('2027-01-31T10:00:00Z','2026-12-01T00:00:00Z','2027-02-28T09:59:59.999Z','2027-02-28T10:00:00Z',
    '2027-03-31T09:59:59Z','2027-03-31T10:00:00Z','2027-04-30T10:00:00Z','2028-02-29T09:00:00Z','2028-02-29T10:00:00Z'),
  ['2027-01-31T10:00:00.000Z','2027-01-31T10:00:00.000Z','2027-02-28T10:00:00.000Z',
    '2027-02-28T10:00:00.000Z','2027-03-31T10:00:00.000Z','2027-04-30T10:00:00.000Z','2028-01-31T10:00:00.000Z','2028-02-29T10:00:00.000Z'])
  assert.deepEqual(starts('2028-02-29T00:00:00Z','2029-02-28T00:00:00Z','2029-03-28T23:00:00Z','2029-03-29T00:00:00Z'),
    ['2029-02-28T00:00:00.000Z','2029-02-28T00:00:00.000Z','2029-03-29T00:00:00.000Z'])
})

test('a hold expires by time alone, and two attempts racing after that give one hold',async()=>{
  const a=await open('expiry','2030-01-01T10:00:00Z','1')
  await a.reserve('r','a')
  assert.deepEqual(await a.reserve('other','a'),no('over_limit'))
  await dev.clock('2030-01-01T10:01:30Z')
  assert.deepEqual(used(await a.read()),['0','0'])
  assert.deepEqual(await a.commit('r','a'),no('hold_expired'))
  assert.deepEqual(await a.reserve('r','a'),no('hold_expired'))
  const [b,c]=await Promise.all([a.reserve('r','b'),a.reserve('r','c')])
  const [won,lost,name]=b.ok ? [b,c,'b'] : [c,b,'c']
  assert.deepEqual([won.replayed,lost.reason],[false,'in_progress'])
  assert.deepEqual(await a.commit('r','a'),no('hold_expired'))
  assert.equal((await a.commit('r',name)).ok,true)
  assert.deepEqual(await a.commit('r','a'),no('hold_expired'))
  assert.deepEqual(used(await a.read()),['1','0'])
  // Releasing an expired hold is allowed, and a clock stepping back reopens nothing.
  const d=await open('back','2030-01-01T10:00:00Z')
  await d.reserve('r','a')
  await dev.clock('2030-01-01T10:02:00Z')
  await d.meter('other','1')
  await dev.clock('2030-01-01T10:00:10Z')
  assert.deepEqual(await d.commit('r','a'),no('hold_expired'))
  assert.equal((await d.release('r','a')).ok,true)
})

test('a grant that expires stops new holds, replays and work in flight',async()=>{
  const a=await open('grant','2030-02-01T10:00:00Z')
  await a.grant('short',Date.parse('2030-02-01T10:00:30Z'))
  const short={grant:'short'}
  await a.reserve('r','a','1',short)
  await a.reserve('s','a','1',short)
  assert.equal((await a.commit('s','a')).ok,true)
  await dev.clock('2030-02-01T10:00:31Z')
  for (const id of ['n','r','s']) assert.deepEqual(await a.reserve(id,'a','1',short),no('grant_expired'))
  assert.deepEqual(await a.commit('r','a'),no('grant_expired'))
  assert.equal((await a.commit('s','a')).replayed,true)
  assert.equal((await a.reserve('s','b')).state,'committed')
  // Unlike a revoke, this leaves the amount held until the caller releases it.
  assert.deepEqual(used(await a.read()),['1','1'])
  assert.equal((await a.release('r','a')).ok,true)
  assert.deepEqual(used(await a.read()),['1','0'])
})

test('a hold counts in the period it was taken in',async()=>{
  for (const [period,last,next] of [['hour','2031-01-01T10:59:40Z','2031-01-01T11:00:05Z'],
    ['day','2031-01-01T23:59:40Z','2031-01-02T00:00:05Z'],['month','2031-01-31T23:59:40Z','2031-02-01T00:00:05Z']]) {
    const a=await open('roll-'+period,last,'2',{period})
    await a.reserve('old','a','2')
    assert.deepEqual(await a.reserve('more','a'),no('over_limit'))
    await dev.clock(next)
    assert.deepEqual(used(await a.read()),['0','0'])
    assert.equal((await a.commit('old','a','2')).ok,true)
    assert.deepEqual(used(await a.read()),['0','0'])
    assert.equal((await a.reserve('new','a','2')).ok,true)
    assert.equal((await check(dev.send,a.where,1)).equal,true)
  }
})

test('a month counted from a purchase, and a meter that ends',async()=>{
  const from=Date.parse('2031-01-31T12:00:00Z')
  const a=await open('anchor','2031-01-31T12:00:00Z','1',{period:'month',from,expiresAt:Date.parse('2031-03-31T12:00:00Z')})
  for (const [i,time] of ['2031-01-31T12:00:01Z','2031-02-28T12:00:00Z'].entries()) {
    await dev.clock(time)
    await a.reserve('r'+i,'a')
    await a.commit('r'+i,'a')
    await dev.clock(new Date(Date.parse(time)+minute).toISOString())
    assert.deepEqual(await a.reserve('x'+i,'a'),no('over_limit'))
  }
  assert.deepEqual(await a.meter('spend','1',{period:'month',from:from+1}),no('period_fixed'))
  const b=await open('ends','2031-03-31T11:59:50Z','5',{expiresAt:Date.parse('2031-03-31T12:00:00Z')})
  await b.reserve('before','a')
  await dev.clock('2031-03-31T12:00:00Z')
  assert.deepEqual(await b.reserve('after','a'),no('no_meter'))
  assert.equal((await b.commit('before','a')).ok,true)
})

test('free calls run out, a purchase pays, and the replay a day later charges neither',async()=>{
  const a=await open('purchase','2032-05-01T23:50:00Z','0')
  await a.meter('free','1',{period:'day'})
  const any=[[{meter:'free',amount:'1'}],[{meter:'spend',amount:'2000'}]]
  const free=await a.reserve('one','a',any)
  await a.commit('one','a',any[0],{result:'answer'})
  assert.deepEqual(await a.reserve('two','a',any),no('over_limit'))
  await dev.send('credit',a.where,{id:'evt_1',meter:'spend',amount:'5000'})
  // The refusal was not remembered, so the same attempt may now succeed.
  const paid=await a.reserve('two','a',any)
  assert.deepEqual(paid.lines,any[1])
  await a.commit('two','a',any[1],{result:'answer'})
  await dev.clock('2032-05-02T00:10:00Z')
  for (const [id,original] of [['one',free],['two',paid]]) {
    const again=await a.reserve(id as string,'new',any)
    assert.deepEqual([again.replayed,again.state,again.lines,again.receipt,again.result],
      [true,'committed',original.lines,original.receipt,'answer'])
  }
  const state=await a.read()
  assert.deepEqual([used(state,'free'),used(state)],[['0','0'],['2000','0']])
})

test('results are kept 48 hours, then pruned in steps, and the charge is still remembered',async()=>{
  const a=await open('prune','2033-01-01T00:00:00Z','500')
  const ids=Array.from({length:120},(_,i)=>'r'+i)
  for (let i=0;i<ids.length;i+=20) await Promise.all(ids.slice(i,i+20).map(async id=>{
    await a.reserve(id,'a')
    await a.commit(id,'a','1',{result:'answer'})
  }))
  const left=async()=>(await Promise.all(ids.map(id=>a.reserve(id,'b')))).filter(r=>r.result==='answer').length
  await dev.clock('2033-01-02T23:59:59Z')
  await dev.object(a.where,'prune')
  assert.equal(await left(),120)
  await dev.clock('2033-01-03T00:10:00Z')
  await dev.object(a.where,'prune')
  assert.equal(await left(),20)
  await dev.object(a.where,'prune')
  const again=await a.reserve('r0','b')
  assert.deepEqual([again.state,again.result,again.commit.lines],['committed',null,[{meter:'spend',amount:'1'}]])
  assert.deepEqual(used(await a.read()),['120','0'])
})

test('a clock that steps back cannot undo an answer, and the journal replays to the same result',async()=>{
  const a=await open('stepback','2034-01-01T10:00:00Z','2')
  await a.reserve('r','a','2')
  await dev.clock('2034-01-01T10:01:30Z')
  assert.deepEqual(await a.commit('r','a','2'),no('hold_expired'))
  await dev.clock('2034-01-01T10:00:20Z')
  // Nothing was journaled at 10:01:30, but an answer depended on it.
  assert.deepEqual(await a.commit('r','a','2'),no('hold_expired'))
  assert.equal((await a.reserve('s','a','2')).expiresAt>=Date.parse('2034-01-01T10:02:30Z'),true)
  assert.ok((await a.commit('s','a','2')).receipt.at>=Date.parse('2034-01-01T10:01:30Z'))
  assert.equal((await check(dev.send,a.where,1)).equal,true)
  const before=await a.read()
  await restore(dev.send,a.where,1)
  assert.deepEqual((await a.read()).meters,before.meters)
  assert.equal((await a.commit('s','a','2')).replayed,true)
})

test('a result left out of the first commit can be added for 48 hours',async()=>{
  const a=await open('late','2034-02-01T00:00:00Z')
  for (const id of ['r','s']) {
    await a.reserve(id,'a')
    await a.commit(id,'a')
  }
  assert.equal((await a.reserve('r','b')).result,null)
  await dev.clock('2034-02-02T23:59:00Z')
  assert.equal((await a.commit('r','a','1',{result:'answer'})).replayed,true)
  assert.equal((await a.reserve('r','b')).result,'answer')
  await dev.clock('2034-02-03T00:00:30Z')
  assert.equal((await a.commit('s','a','1',{result:'answer'})).replayed,true)
  assert.equal((await a.reserve('s','b')).result,null)
  // Its 48 hours began with the commit.
  await dev.object(a.where,'prune')
  assert.equal((await a.reserve('r','b')).result,null)
})

test('a hold whose grant has expired gives way to a new attempt at once',async()=>{
  const a=await open('lapsed','2034-03-01T10:00:00Z','5')
  await a.grant('short',Date.parse('2034-03-01T10:00:10Z'))
  await a.reserve('r','a','5',{grant:'short'})
  assert.equal((await a.reserve('r','b','5')).reason,'in_progress')
  await dev.clock('2034-03-01T10:00:11Z')
  // Its amount is free again too.
  assert.equal((await a.reserve('r','b','5')).replayed,false)
  assert.deepEqual(used(await a.read()),['0','5'])
  // Renewing the grant does not bring the old hold back.
  await a.grant('short',Date.parse('2034-03-01T11:00:00Z'))
  assert.deepEqual(await a.commit('r','a','5'),no('grant_expired'))
  assert.equal((await a.reserve('r','a','5')).reason,'in_progress')
  assert.equal((await a.commit('r','b','5')).ok,true)
  assert.deepEqual(used(await a.read()),['5','0'])
  assert.equal((await check(dev.send,a.where,1)).equal,true)
})

test('a credit cannot raise an expired meter or pass 38 digits',async()=>{
  const a=await open('credit','2034-04-01T10:00:00Z','9'.repeat(37),{expiresAt:Date.parse('2034-04-01T11:00:00Z')})
  const credit=(id:string,amount:string)=>dev.send('credit',a.where,{id,meter:'spend',amount})
  assert.deepEqual(await credit('a','9'.repeat(38)),no('invalid_request'))
  assert.equal((await credit('b','1')).ok,true)
  await dev.clock('2034-04-01T11:00:00Z')
  assert.deepEqual(await credit('c','1'),no('no_meter'))
  assert.equal((await credit('b','1')).replayed,true)
  assert.equal((await a.read()).meters[0].limit,'1'+'0'.repeat(37))
})
