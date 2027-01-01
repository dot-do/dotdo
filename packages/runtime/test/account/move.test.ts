import {after, before, test} from 'node:test'
import assert from 'node:assert/strict'
import {sha256} from 'digital-objects/durable-contract'
import {check, restore, type Send} from '../../src/account/restore.ts'
import {account, at, no, start, used} from './start.ts'

let dev:Awaited<ReturnType<typeof start>>, other:typeof dev
before(async()=>{ [dev,other]=await Promise.all([start(),start()]) })
after(()=>Promise.all([dev.close(),other.close()]))
const open=async(name:string,send:Send=dev.send)=>{
  const where={...at,account:name}, a=account(send,where)
  await a.grant()
  await a.meter('spend','100000')
  return {...a,where}
}
const charge=async(a:Awaited<ReturnType<typeof open>>,id:string,amount='5')=>{
  await a.reserve(id,'a',amount)
  return a.commit(id,'a',amount)
}
const copyOf=async(send:Send,where:typeof at)=>send('export',where,{epoch:1,after:'0:0',limit:1000})
/** Put an object back to an earlier journal entry, as a point-in-time recovery would. */
const rewind=async(where:typeof at,seq:number)=>{
  const sql=(q:string,...args:unknown[])=>dev.object(where,'sql',q,...args)
  const ids=(await sql('SELECT version FROM owner_versions WHERE pos>?',String(seq).padStart(20,'0')))
    .map((r:any)=>JSON.parse(JSON.parse(r.version).data).id)
  for (const id of ids) for (const q of ["DELETE FROM owner_docs WHERE type='action' AND id=?",'DELETE FROM account_actions WHERE id=?',
    'DELETE FROM account_attempts WHERE id=?','DELETE FROM account_counted WHERE id=?']) await sql(q,id)
  await sql('DELETE FROM account_held')
  await sql('DELETE FROM account_usage')
  await sql('DELETE FROM owner_versions WHERE pos>?',String(seq).padStart(20,'0'))
  await sql("UPDATE account_meta SET value=? WHERE key='counted'",String(seq).padStart(20,'0'))
}

test('a longer copy of another journal never stops a healthy account',async()=>{
  const a=await open('healthy'), b=await open('healthy',other.send)
  const paid=await charge(a,'r')
  await a.reserve('live','a','1')
  for (let i=0;i<6;i++) await b.reserve('z'+i,'a','0')
  const page=await copyOf(other.send,a.where)
  assert.equal((await dev.send('import',a.where,{epoch:2,rows:page.rows,results:[]})).ok,true)
  const head=(await a.read()).head
  for (let i=0;i<2;i++) {
    const refused=await dev.send('move',a.where,{epoch:1})
    assert.deepEqual([refused.reason,refused.head,refused.lost],['diverged',{epoch:1,...head},{count:5,from:'1:1',through:'1:5'}])
  }
  // It serves, and it never drops an entry nobody named.
  assert.equal((await a.commit('live','a','1')).ok,true)
  assert.equal((await dev.send('move',a.where,{epoch:1,expect:{epoch:1,...head}})).reason,'diverged')
  assert.deepEqual(await a.commit('r','a','5'),{...paid,replayed:true})
  await assert.rejects(restore(dev.send,a.where,1),/import: invalid_export/)
  // Throw the bad copy away and take a good one.
  assert.deepEqual(await dev.send('discard',a.where,{epoch:2}),{ok:true})
  assert.deepEqual(await restore(dev.send,a.where,1),{ok:true,epoch:2})
  assert.deepEqual(used(await a.read()),['6','0'])
  assert.equal((await check(dev.send,a.where,2)).equal,true)
})

test('only an epoch that never served can be discarded',async()=>{
  const a=await open('discard')
  await charge(a,'r')
  assert.deepEqual(await dev.send('discard',a.where,{epoch:1}),no('invalid_request'))
  await restore(dev.send,a.where,1)
  assert.deepEqual(await dev.send('discard',a.where,{epoch:2}),no('already_active'))
  await restore(dev.send,a.where,2)
  // Epoch 2 no longer serves, but it did.
  assert.deepEqual(await dev.send('discard',a.where,{epoch:2}),no('already_active'))
  assert.deepEqual(await dev.as('manage')('discard',a.where,{epoch:4}),no('forbidden'))
  assert.deepEqual(used(await a.read()),['5','0'])
})

test('an original that is shorter than the copy is replaced only by name',async()=>{
  const a=await open('prefix')
  const r=await charge(a,'r'), s=await charge(a,'s')
  const page=await copyOf(dev.send,a.where)
  await rewind(a.where,4)
  await dev.send('import',a.where,{epoch:2,rows:page.rows,results:page.results})
  // Both heads are reported. What it accepted after the copy was taken, nobody can count.
  const last=page.rows.at(-1), copy={epoch:1,seq:last.seq,digest:last.digest}, lost={count:null,from:'1:7',through:null}
  const refused=await dev.send('move',a.where,{epoch:1})
  assert.deepEqual([refused.reason,refused.head.seq,refused.copy,refused.lost],['diverged','4',copy,lost])
  assert.equal((await a.read()).epoch,1)
  assert.deepEqual(await dev.send('move',a.where,{epoch:1,expect:copy}),{ok:true,epoch:2,lost})
  for (const [id,done] of [['r',r],['s',s]] as const) assert.deepEqual(await a.commit(id,'a','5'),{...done,replayed:true})
  assert.deepEqual(used(await a.read()),['10','0'])
})

test('an original that lost entries and then diverged is left only by name, and the loss is journaled',async()=>{
  const a=await open('damaged')
  await charge(a,'r')
  await charge(a,'s')
  const page=await copyOf(dev.send,a.where)
  await rewind(a.where,4)
  await a.reserve('t','a','1')
  await a.reserve('u','a','1')
  await dev.send('import',a.where,{epoch:2,rows:page.rows,results:page.results})
  const lost={count:2,from:'1:5',through:'1:6'}
  const refused=await dev.send('move',a.where,{epoch:1})
  assert.deepEqual([refused.reason,refused.lost],['diverged',lost])
  assert.equal((await a.reserve('t','a','1')).replayed,true)
  const expect=refused.copy
  assert.equal((await dev.send('move',a.where,{epoch:1,expect:{...expect,digest:'0'.repeat(64)}})).reason,'diverged')
  // The same answer again after a lost reply.
  for (let i=0;i<2;i++) assert.deepEqual(await dev.send('move',a.where,{epoch:1,expect}),{ok:true,epoch:2,lost})
  assert.deepEqual((({reason,lost})=>[reason,lost])(await dev.send('move',a.where,{epoch:1})),['already_active',lost])
  assert.deepEqual(used(await a.read()),['10','0'])
  assert.deepEqual(JSON.parse((await a.journal()).at(-1).data),{from:expect,original:refused.head,lost})
  // The choice is in the journal, and a further copy carries it.
  assert.deepEqual(await restore(dev.send,a.where,2),{ok:true,epoch:3})
  assert.equal((await check(dev.send,a.where,3)).equal,true)
})

test('a move repeated after the next epoch is active does not drop later charges',async()=>{
  const a=await open('pointer')
  await restore(dev.send,a.where,1)
  await a.reserve('q','a','1')
  // Recovery of the old object alone loses its pointer, and it serves again.
  await dev.object(a.where,'sql',"DELETE FROM account_meta WHERE key='moved'")
  const paid=await charge(a,'paid','7')
  assert.equal(paid.receipt.epoch,1)
  const refused=await dev.send('move',a.where,{epoch:1})
  assert.deepEqual([refused.reason,refused.lost],['already_active',{count:2,from:'1:3',through:'1:4'}])
  await assert.rejects(restore(dev.send,a.where,1),/already_active/)
  assert.deepEqual(await a.commit('paid','a','7'),{...paid,replayed:true})
  // No name changes that. The next epoch has started, and the charge is not in it.
  for (const expect of [refused.head,refused.copy]) assert.deepEqual(await dev.send('move',a.where,{epoch:1,expect}),refused)
  assert.deepEqual(used(await a.read()),['7','0'])
})

test('a damaged copy never takes over, and the source names where a good one starts',async()=>{
  const a=await open('outside')
  for (const id of ['r','s']) await charge(a,id)
  const page=await copyOf(dev.send,a.where), last=page.rows.at(-1)
  const source=(rows:unknown[]):Send=>async(_call,_at,body:any)=>{
    const from=Number(body.after.split(':')[1])
    return {ok:true,rows:rows.slice(from,from+2),results:[],next:'1:'+Math.min(from+2,rows.length),head:'1:'+rows.length,digest:last.digest}
  }
  await dev.object(a.where,'lose')
  const broken=source(page.rows.map((row:any,i:number)=>i===3 ? {...row,data:'{}'} : row))
  await assert.rejects(restore(dev.send,a.where,1,broken),/import: invalid_export/)
  // The part that was imported does not start by itself.
  assert.equal((await dev.send('move',a.where,{epoch:1})).reason,'diverged')
  const lost={count:null,from:'1:7',through:null}
  assert.deepEqual(await restore(dev.send,a.where,1,source(page.rows)),{ok:true,epoch:2,lost})
  assert.deepEqual(used(await a.read()),['10','0'])
})

test('an epoch that lost its storage points on to the one that serves, and is never started again',async()=>{
  const a=await open('chain')
  await charge(a,'r')
  await restore(dev.send,a.where,1)
  await restore(dev.send,a.where,2)
  const paid=await charge(a,'late')
  assert.equal(paid.receipt.epoch,3)
  for (const epoch of [2,1]) {
    await dev.objectIn(epoch,a.where,'lose')
    assert.deepEqual(await a.commit('late','a','5'),{...paid,replayed:true})
  }
  assert.deepEqual(used(await a.read()),['10','0'])
})

test('a seal is refused when the original has advanced since the proof, and a pause ends by itself',async()=>{
  const a=await open('advance')
  const {head}=await a.read()
  await a.reserve('r','a')
  assert.deepEqual(await dev.object(a.where,'seal',a.where,1,{epoch:1,...head},{copy:'c',started:false},false),no('head_moved'))
  assert.equal((await a.reserve('s','a')).ok,true)
  await dev.object(a.where,'pause',a.where,1)
  assert.deepEqual(await a.reserve('t','a'),no('moving'))
  assert.equal((await a.read()).ok,true)
  await new Promise(done=>setTimeout(done,3200))
  assert.equal((await a.reserve('t','a')).ok,true)
})

test('with large results the account is paused for the last entries only',async()=>{
  const a=await open('large'), big='x'.repeat(64*1024), resultHash=sha256(big)
  for (let i=0;i<60;i+=20) await Promise.all(Array.from({length:20},async(_,j)=>{
    await a.reserve('b'+(i+j),'a')
    assert.equal((await a.commit('b'+(i+j),'a','1',{result:big,resultHash})).ok,true)
  }))
  const calls:string[]=[]
  const spy:Send=async(call,where,body)=>{
    const answer=await dev.send(call,where,body)
    calls.push(call)
    if (call==='move') return answer
    // Until the move itself, the original accepts changes.
    const id='during-'+calls.length
    assert.equal((await a.reserve(id,'a')).ok,true)
    return answer
  }
  const began=Date.now()
  await restore(spy,a.where,1)
  assert.ok(calls.filter(c=>c==='export').length>2)
  assert.equal(calls.filter(c=>c==='move').length,1)
  assert.ok(Date.now()-began<60_000)
  assert.equal((await a.reserve('b59','z')).result,big)
  assert.equal((await check(dev.send,a.where,2)).equal,true)
})
