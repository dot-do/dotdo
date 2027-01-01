import {after, before, test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {sealVersion, type Version} from 'digital-objects/durable-contract'
import {restore, type Send} from '../../src/account/restore.ts'
import {account, at, no, start, used} from './start.ts'

let dev:Awaited<ReturnType<typeof start>>
before(async()=>{ dev=await start() })
after(()=>dev.close())
const open=async(name:string,send:Send=dev.send)=>{
  const where={...at,account:name}, a=account(send,where)
  await a.grant()
  await a.grant('gone')
  await a.meter('spend','100')
  await a.meter('free','3',{period:'day'})
  await a.reserve('done','a','5')
  const done=await a.commit('done','a','4',{result:'answer'})
  await a.reserve('held','a',[[{meter:'free',amount:'1'},{meter:'spend',amount:'7'}]])
  await a.reserve('ended','a','2')
  await a.reserve('back','a','2')
  await a.release('back','a')
  await a.reserve('cut','a','2',{grant:'gone'})
  await a.revoke('gone')
  return {...a,where,done,send}
}
const state=(s:any)=>({meters:s.meters,grants:s.grants,holds:s.holds,openHolds:s.openHolds})

test('a restored account gives the same answers, and the old object sends callers on',async()=>{
  const a=await open('restore')
  const before=await a.read(), live=(await dev.send('check',a.where,{epoch:1}))
  const first=await a.reserve('done','z')
  assert.equal(live.equal,true)
  assert.deepEqual(await restore(dev.send,a.where,1),{ok:true,epoch:2})
  // Repeating a finished restore changes nothing.
  assert.deepEqual(await restore(dev.send,a.where,1),{ok:true,epoch:2})
  const now=await a.read()
  assert.equal(now.epoch,2)
  assert.deepEqual(state(now),state(before))
  const copy=await dev.send('check',a.where,{epoch:2})
  assert.deepEqual([copy.equal,copy.live],[true,live.live])
  // Old receipts, results, holds and refusals carry over.
  assert.deepEqual(await a.reserve('done','z'),first)
  assert.deepEqual(await a.commit('done','a','4'),{...a.done,replayed:true})
  assert.deepEqual(await a.commit('cut','a','2'),no('grant_revoked'))
  assert.deepEqual(await a.commit('back','a','2'),no('already_released'))
  const late=await a.commit('held','a',[{meter:'free',amount:'1'},{meter:'spend',amount:'7'}])
  assert.deepEqual([late.ok,late.receipt.epoch],[true,2])
  // The journal reads as one sequence, for a copy that stopped anywhere.
  const rows=await a.journal()
  assert.deepEqual(rows.map(r=>r.epoch+':'+r.seq),[...Array.from({length:12},(_,i)=>'1:'+(i+1)),'2:1','2:2'])
  assert.deepEqual(JSON.parse(rows[12].data).from,{epoch:1,seq:'12',digest:rows[11].digest})
  const old=await dev.send('export',a.where,{epoch:1,after:'0:0',limit:1000})
  assert.deepEqual(old.rows,rows.slice(0,12))
  // And again, from the restored object into a third.
  assert.deepEqual(await restore(dev.send,a.where,2),{ok:true,epoch:3})
  assert.deepEqual(await a.commit('held','a',[{meter:'free',amount:'1'},{meter:'spend',amount:'7'}]),{...late,replayed:true})
  assert.deepEqual(state(await a.read()).meters,(await a.read()).meters)
  assert.equal((await dev.send('check',a.where,{epoch:3})).equal,true)
  assert.deepEqual(used(await a.read()),['11','2'])
})

test('a restore under load keeps every acknowledged charge, once',async()=>{
  const a=await open('busy')
  const acked:string[]=[]
  let run=true
  const writer=async(w:number)=>{
    for (let i=0;run && i<5000;i++) {
      const id=`w${w}-${i}`
      let held
      while ((held=await a.reserve(id,'a','0')).reason==='moving') await new Promise(r=>setTimeout(r,5))
      assert.equal(held.ok,true,held.reason)
      let done
      while ((done=await a.commit(id,'a','0')).reason==='moving') await new Promise(r=>setTimeout(r,5))
      assert.equal(done.ok,true,done.reason)
      acked.push(JSON.stringify([id,done.receipt]))
    }
  }
  const writers=[0,1,2,3].map(writer)
  await new Promise(r=>setTimeout(r,200))
  await restore(dev.send,a.where,1)
  await new Promise(r=>setTimeout(r,100))
  run=false
  await Promise.all(writers)
  assert.ok(acked.some(x=>x.includes('"epoch":1')) && acked.some(x=>x.includes('"epoch":2')))
  const commits=(await a.journal()).filter(r=>r.event==='commit').map(r=>JSON.parse(r.data).id)
  assert.equal(new Set(commits).size,commits.length)
  assert.equal(commits.length,acked.length+1)
  // Every one is counted above. Replay a spread of them.
  for (const line of acked.filter((_,i)=>i%7===0)) {
    const [id,receipt]=JSON.parse(line)
    assert.deepEqual((await a.commit(id,'a','0')).receipt,receipt)
  }
  assert.equal((await dev.send('check',a.where,{epoch:2})).equal,true)
})

test('an incomplete, altered or foreign copy never takes over',async()=>{
  const a=await open('guard'), b=await open('neighbour')
  const page=await dev.send('export',a.where,{epoch:1,after:'0:0',limit:1000})
  // Without a copy, a move does not stop the account.
  assert.deepEqual(await dev.send('move',a.where,{epoch:1}),no('import_incomplete'))
  assert.equal((await a.read()).ok,true)
  const take=(rows:unknown[],results:unknown[]=page.results,where=a.where,epoch=2)=>dev.send('import',where,{epoch,rows,results} as any)
  const {digest:_d,h:_h,schema:_s,...fields}=page.rows[5] as Version
  const forged=sealVersion({...fields,data:fields.data.replace('"5"','"1"')})
  const bad=no('invalid_export')
  assert.deepEqual(await take(page.rows.slice(1)),bad)
  assert.deepEqual(await take([...page.rows.slice(0,5),{...page.rows[5],data:'{}'}]),bad)
  assert.deepEqual(await take([...page.rows.slice(0,4),forged,...page.rows.slice(5)]),bad)
  assert.deepEqual(await take(page.rows,[{id:'done',result:'forged'}]),bad)
  assert.deepEqual(await take(page.rows,page.results,b.where),bad)
  assert.deepEqual(await take(page.rows,page.results,a.where,1),no('invalid_request'))
  // A well-formed copy of some other journal cannot stop the account either.
  const other=await open('other'), {digest:_a,h:_b,schema:_c,...start1}=(await other.journal())[0] as Version
  assert.equal((await take([sealVersion({...start1,act:'forged'})],[],other.where)).ok,true)
  assert.deepEqual(await dev.send('move',other.where,{epoch:1}),bad)
  assert.equal((await other.read()).ok,true)
  // Nothing above was kept. A partial copy is, and cannot be activated.
  assert.deepEqual(await take(page.rows.slice(0,8)),{ok:true,through:'1:8'})
  assert.deepEqual(await dev.send('move',a.where,{epoch:1}),no('import_incomplete'))
  for (const answer of [await a.read(),await a.reserve('n','a'),await a.commit('done','a','4'),await dev.send('move',a.where,{epoch:2})]) {
    assert.deepEqual(answer,no('moving'))
  }
  assert.deepEqual(await restore(dev.send,a.where,1),{ok:true,epoch:2})
  assert.equal((await a.commit('done','a','4')).replayed,true)
  const {digest:_x,h:_y,schema:_z,...last}=page.rows.at(-1) as Version
  const extra=sealVersion({...last,seq:'13',prev:page.rows.at(-1).digest,act:'more'})
  assert.deepEqual(await take([...page.rows,extra]),no('already_active'))
  assert.equal((await take(page.rows)).ok,true)
})

test('an object refuses another account, writes that bypass its rules, and notices altered balances',async()=>{
  const a=await open('object')
  const stranger={...a.where,account:'stranger'}
  assert.match(await dev.object(a.where,'read',stranger,1),/unavailable/)
  assert.match(await dev.object(a.where,'read',a.where,2),/unavailable/)
  assert.equal((await dev.object(a.where,'read',a.where,1)).ok,true)
  const [row]=await a.journal()
  const {tenant,env,ns,branch,variant,owner,obj,gen,epoch}=row
  assert.match(await dev.object(a.where,'mutate',{tenant,env,ns,branch,variant,owner,obj,gen,epoch},{actor:'x',session:'x',act:'x',key:'x',
    step:0,type:'grant',id:'x',event:'putGrant',data:'{}'}),/forbidden/)
  assert.equal((await dev.send('check',a.where,{epoch:1})).equal,true)
  await dev.object(a.where,'tamper')
  assert.equal((await dev.send('check',a.where,{epoch:1})).equal,false)
  assert.deepEqual(used(await a.read()),['1','9'])
})

test('an export restores an account whose own storage was lost',async t=>{
  const a=await open('lost'), before=await a.read()
  const fresh=await start()
  t.after(()=>fresh.close())
  assert.deepEqual(await restore(fresh.send,a.where,1,dev.send),{ok:true,epoch:2})
  const b=account(fresh.send,a.where)
  assert.deepEqual(state(await b.read()),state(before))
  assert.deepEqual(await b.commit('done','a','4'),{...a.done,replayed:true})
  assert.equal((await b.reserve('done','z')).result,'answer')
  assert.equal((await fresh.send('check',a.where,{epoch:2})).equal,true)
})

test('a restore interrupted at any step finishes when repeated',async()=>{
  for (let stop=1;stop<=6;stop++) {
    const a=await open('stop-'+stop)
    let left=stop
    const flaky:Send=async(call,where,body)=>{
      const answer=await dev.send(call,where,body)
      // The step happened. Its reply was lost and the operator's process died.
      if (!--left) throw Error('died')
      return answer
    }
    try { await restore(flaky,a.where,1) } catch (error) { assert.match(String(error),/died/) }
    assert.deepEqual(await restore(dev.send,a.where,1),{ok:true,epoch:2})
    assert.equal((await a.commit('done','a','4')).replayed,true)
    assert.deepEqual(used(await a.read()),['4','9'])
  }
})

test('a newer build upgrades live data, and the older one runs on it or refuses',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dotdo-account-'))
  let now=await start({dir})
  t.after(async()=>{ await now.close(); await rm(dir,{recursive:true,force:true}) })
  const swap=async(later:number)=>{
    await now.close()
    now=await start({dir,later})
    return account(now.send,{...at,account:'upgrade'})
  }
  const a=await open('upgrade',now.send)
  const before=state(await a.read())
  for (const [later,id] of [[1,'newer'],[0,'rolled back'],[1,'newer again']] as [number,string][]) {
    const b=await swap(later)
    if (later===1 && id==='newer') assert.deepEqual(state(await b.read()),before)
    assert.deepEqual(await b.commit('done','a','4'),{...a.done,replayed:true})
    await b.reserve(id,'a')
    assert.equal((await b.commit(id,'a')).ok,true)
    assert.equal((await now.send('check',a.where,{epoch:1})).equal,true)
  }
  assert.equal(used(await (await swap(2)).read())[0],'7')
  // That step says older builds can no longer run on the data.
  const old=await swap(0)
  assert.deepEqual(await old.read(),no('unsupported_schema'))
  assert.deepEqual(await old.reserve('x','a'),no('unsupported_schema'))
  const back=await swap(2)
  assert.equal(used(await back.read())[0],'7')
  assert.equal((await back.commit('held','a',[{meter:'free',amount:'1'},{meter:'spend',amount:'7'}])).ok,true)
})
