import {test} from 'node:test'
import assert from 'node:assert/strict'
import {check, restore} from '../../src/account/restore.ts'
import type {Line} from '../../src/account/contract.ts'
import {account, at, start} from './start.ts'

/** A second, deliberately plain account: it reads the journal and recomputes every decision. */
function model(rows:any[]) {
  const meters=new Map<string,any>(), grants=new Map<string,any>(), holds:any[]=[], used=new Map<string,bigint>(), chosen=new Map<string,Line[]>()
  let now=0
  const window=(meter:string)=>meter+'@'+(meters.get(meter).period==='hour' ? Math.floor(now/3_600_000) : '')
  const open=()=>holds.filter(h=>h.state==='held' && h.expires>now)
  const held=(key:string)=>open().flatMap(h=>h.lines).filter(l=>l.key===key).reduce((n,l)=>n+BigInt(l.amount),0n)
  for (const row of rows) {
    now=Math.max(now,row.ts,Number(row.session.split('@')[1] ?? 0))
    const b=JSON.parse(row.data)
    if (row.event==='setMeter') meters.set(b.meter,{period:b.period,limit:BigInt(b.limit),expires:b.expiresAt ?? Infinity})
    if (row.event==='credit') meters.get(b.meter).limit+=BigInt(b.amount)
    if (row.event==='putGrant') grants.set(b.grant,{expires:b.expiresAt ?? Infinity})
    if (row.event==='revokeGrant') {
      for (const h of open()) if (h.grant===b.grant) h.state='ended'
      grants.set(b.grant,{expires:-1})
    }
    if (row.event==='reserve') {
      assert.ok(grants.get(b.grant).expires>now,'reserved without a grant')
      for (const h of holds) if (h.id===b.id) {
        assert.notEqual(h.state,'committed','reserved a committed action')
        if (h.state==='held' && h.expires>now) {
          assert.ok(grants.get(h.grant).expires<=now,'two holds for one action')
          h.state='ended'
        }
      }
      const lines=b.anyOf.find((any:Line[])=>any.every(l=>{
        const m=meters.get(l.meter)
        return m.expires>now && (used.get(window(l.meter)) ?? 0n)+held(window(l.meter))+BigInt(l.amount)<=m.limit
      }))
      assert.ok(lines,'reserved more than the limit')
      chosen.set(row.epoch+':'+row.seq,lines)
      holds.push({...b,state:'held',expires:now+b.ttlMs,lines:lines.map((l:Line)=>({...l,key:window(l.meter)}))})
    }
    if (row.event==='commit' || row.event==='release') {
      const h=holds.find(h=>h.id===b.id && h.attempt===b.attempt)
      if (row.event==='commit') {
        assert.ok(h.state==='held' && h.expires>now && grants.get(h.grant).expires>now,'charged without a hold')
        for (const l of b.lines) {
          const own=h.lines.find((x:Line)=>x.meter===l.meter)
          assert.ok(BigInt(l.amount)<=BigInt(own.amount))
          used.set(own.key,(used.get(own.key) ?? 0n)+BigInt(l.amount))
        }
      } else assert.ok(!holds.some(h=>h.id===b.id && h.state==='committed'))
      h.state=row.event==='commit' ? 'committed' : 'ended'
    }
  }
  return {chosen,at(time:number,meter:string) {
    now=Math.max(now,time)
    return [meters.get(meter).limit,used.get(window(meter)) ?? 0n,held(window(meter))].map(String)
  }}
}

test('random concurrent calls, clock steps, limit changes and restores keep every rule',async t=>{
  const dev=await start()
  t.after(()=>dev.close())
  let seed=75
  const pick=(n:number)=>{ seed=(seed*1103515245+12345)&0x7fffffff; return (seed>>8)%n }
  let now=Date.parse('2031-01-01T00:59:00Z'), calls=0, charges=0
  for (let round=0;round<10;round++) {
    await dev.clock(now)
    const where={...at,account:'fuzz_'+round}, a=account(dev.send,where)
    await a.grant('k0')
    await a.grant('k1')
    await a.meter('none','40')
    await a.meter('hour','8',{period:'hour'})
    const receipts=new Map<string,string>(), lines=new Map<string,Line[]>(), latest=new Map<string,Line[]>()
    const note=(answer:any)=>{
      if (!answer.ok || !answer.receipt) return
      for (const receipt of [answer.receipt,answer.commit]) if (receipt) {
        const key=receipt.epoch+':'+receipt.seq, text=JSON.stringify(receipt)
        assert.equal(receipts.get(key) ?? text,text)
        receipts.set(key,text)
        if (receipt.call==='reserve') {
          assert.deepEqual(lines.get(key) ?? answer.lines,answer.lines)
          lines.set(key,answer.lines)
        }
      }
    }
    for (let step=0,epoch=1;step<10;step++) {
      await Promise.all(Array.from({length:12},async()=>{
        const id='i'+((step>>1)*4+pick(8)), attempt='t'+pick(2), amount=String(pick(5)), grant='k'+pick(2), kind=pick(24), both=pick(2)
        const any=pick(2) ? [[{meter:'none',amount}]] : [[{meter:'hour',amount}],[{meter:'none',amount}]]
        const answer=await (kind<9 ? a.reserve(id,attempt,any,{grant,ttlMs:1+pick(3)*20_000}) :
          kind<16 ? a.commit(id,attempt,pick(5) && latest.get(id+attempt) || [{meter:'none',amount}],pick(2) ? {result:'answer'} : {}) :
          kind<18 ? a.release(id,attempt) :
          kind===18 ? a.meter('none',String(pick(60)),pick(4) ? {} : {expiresAt:now+(pick(5)-2)*10_000}) :
          kind===19 ? a.meter('hour',String(pick(12)),{period:'hour'}) :
          kind===20 ? a.grant(grant,pick(4) ? null : now+(pick(5)-1)*10_000) :
          kind===21 ? pick(30) ? a.read() : a.revoke(grant) :
          dev.send('credit',where,{id:'credit'+pick(3),meter:'none',amount:'1'}))
        calls++
        note(answer)
        if (answer.lines) latest.set(id+attempt,answer.lines)
        if (kind<9 && both && answer.ok && answer.state==='held') {
          calls++
          note(await a.commit(id,attempt,answer.lines,{result:'answer'}))
        }
      }))
      if (step===5 && round%2===0) epoch=(await restore(dev.send,where,epoch)).epoch
      now+=pick(4)===0 ? -10_000 : pick(3)*15_000
      await dev.clock(now)
      if (step===9) assert.equal((await check(dev.send,where,epoch)).equal,true)
    }
    const rows=await a.journal(), plain=model(rows), state=await a.read()
    for (const [key,value] of lines) assert.deepEqual(plain.chosen.get(key),value)
    for (const m of state.meters) assert.deepEqual([m.limit,m.used,m.held],plain.at(state.at,m.meter))
    // Nothing is in the journal that no caller was told.
    for (const row of rows) if (['reserve','commit'].includes(row.event)) assert.ok(receipts.has(row.epoch+':'+row.seq))
    charges+=rows.filter(r=>r.event==='commit').length
    now+=3_600_000
  }
  assert.ok(calls>=1200 && charges>50,`${calls} calls, ${charges} charges`)
})
