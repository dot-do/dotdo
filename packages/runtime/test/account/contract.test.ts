import {after, before, test} from 'node:test'
import assert from 'node:assert/strict'
import {sha256, verifyVersion, ZERO} from 'digital-objects/durable-contract'
import {objectName} from '../../src/account/contract.ts'
import {account, answerHash, at, no, start, used} from './start.ts'

let dev:Awaited<ReturnType<typeof start>>
before(async()=>{ dev=await start() })
after(()=>dev.close())
const open=async(name:string,limit='10')=>{
  const where={...at,account:name}, a=account(dev.send,where)
  assert.equal((await a.grant()).ok,true)
  assert.equal((await a.meter('spend',limit)).ok,true)
  return {...a,where}
}

test('an action is reserved, committed and charged once, with the same receipts on every replay',async()=>{
  const a=await open('flow')
  const held=await a.reserve('r','a','3')
  assert.deepEqual([held.replayed,held.state,held.lines],[false,'held',[{meter:'spend',amount:'3'}]])
  assert.deepEqual(Object.keys(held.receipt),['tenant','env','ns','account','epoch','seq','digest','call','id','inputHash'])
  assert.deepEqual(used(await a.read()),['0','3'])
  const done=await a.commit('r','a','2',{result:'answer'})
  assert.deepEqual([done.receipt.operation,done.receipt.grant,done.receipt.lines,done.receipt.resultHash,done.receipt.call],
    ['lookup','key_1',[{meter:'spend',amount:'2'}],answerHash,'commit'])
  assert.ok(Number.isSafeInteger(done.receipt.at))
  assert.deepEqual(used(await a.read()),['2','0'])
  for (const attempt of ['a','b']) {
    const again=await a.reserve('r',attempt,'9')
    assert.deepEqual([again.replayed,again.state,again.result],[true,'committed','answer'])
    assert.deepEqual([again.receipt,again.commit,again.lines],[held.receipt,done.receipt,held.lines])
  }
  assert.deepEqual(await a.commit('r','a','2'),{...done,replayed:true})
  assert.deepEqual(used(await a.read()),['2','0'])
  assert.equal((await a.journal()).length,4)
})

test('a changed question, commit or release under a used id is refused',async()=>{
  const a=await open('reuse')
  await a.grant('key_1',null,['lookup','search'])
  await a.reserve('r','a')
  assert.deepEqual(await a.reserve('r','a','1',{requestHash:sha256('other')}),no('id_reused'))
  assert.deepEqual(await a.reserve('r','a','1',{operation:'search'}),no('id_reused'))
  await a.commit('r','a','1')
  assert.deepEqual(await a.commit('r','a','0'),no('id_reused'))
  assert.deepEqual(await a.commit('r','a','1',{resultHash:sha256('other')}),no('id_reused'))
  await a.reserve('s','a')
  const released=await a.release('s','a')
  assert.deepEqual(await a.release('s','a'),{...released,replayed:true})
  assert.deepEqual(await a.release('s','a','another reason'),no('id_reused'))
  // Administrative calls share the same ids and compare everything.
  assert.deepEqual(await dev.send('credit',a.where,{id:'r',meter:'spend',amount:'1'}),no('id_reused'))
  const paid=await dev.send('credit',a.where,{id:'evt_1',meter:'spend',amount:'5'})
  assert.deepEqual(await dev.send('credit',a.where,{id:'evt_1',meter:'spend',amount:'5'}),{...paid,replayed:true})
  assert.deepEqual(await dev.send('credit',a.where,{id:'evt_1',meter:'spend',amount:'6'}),no('id_reused'))
  assert.equal((await a.read()).meters[0].limit,'15')
  assert.deepEqual(await a.reserve('evt_1','a'),no('id_reused'))
})

test('every refusal is given for its own reason and changes nothing',async()=>{
  const a=await open('refusals','5')
  await a.grant('old',1)
  await a.grant('gone')
  await a.revoke('gone')
  await a.meter('over','5',{expiresAt:1})
  await a.meter('calls','5',{period:'day'})
  await a.reserve('held','a','2')
  await a.reserve('released','a')
  await a.release('released','a')
  await a.reserve('done','a')
  await a.commit('done','a')
  const before=[await a.read(),(await a.journal()).length]
  const line=(meter:string,amount='1')=>({meter,amount})
  const refused:[string,Promise<any>][]=[
    ['no_grant',a.reserve('n','a','1',{grant:'nobody'})],
    ['grant_revoked',a.reserve('n','a','1',{grant:'gone'})],
    ['grant_expired',a.reserve('n','a','1',{grant:'old'})],
    ['not_allowed',a.reserve('n','a','1',{operation:'delete'})],
    ['no_meter',a.reserve('n','a',[[line('nothing')],[line('over')]])],
    ['over_limit',a.reserve('n','a','3')],
    ['over_limit',a.reserve('n','a',[[line('nothing')],[line('spend','9')]])],
    ['grant_revoked',a.grant('gone')],
    ['no_meter',dev.send('credit',a.where,{id:'c1',meter:'nothing',amount:'1'})],
    ['no_meter',dev.send('credit',a.where,{id:'c2',meter:'calls',amount:'1'})],
    ['period_fixed',a.meter('calls','5',{period:'month'})],
    ['no_reservation',a.commit('n','a')],
    ['no_reservation',a.commit('held','b')],
    ['over_hold',a.commit('held','a','3')],
    ['wrong_meters',a.commit('held','a',[])],
    ['wrong_meters',a.commit('held','a',[line('calls')])],
    ['wrong_meters',a.commit('held','a',[line('spend'),line('calls')])],
    ['already_released',a.commit('released','a')],
    ['already_released',a.reserve('released','a')],
    ['no_reservation',a.release('n','a')],
    ['already_committed',a.release('done','a')],
  ]
  for (const [i,[reason,answer]] of refused.entries()) assert.deepEqual(await answer,no(reason),`${i} ${reason}`)
  const now=await a.read()
  assert.deepEqual([{...now,at:0},(await a.journal()).length],[{...before[0],at:0},before[1]])
})

test('the first alternative that fits is held, completely or not at all',async()=>{
  const a=await open('choices','2')
  await a.meter('free','1',{period:'day'})
  await a.meter('calls','1')
  const any=[[{meter:'free',amount:'1'}],[{meter:'calls',amount:'1'},{meter:'spend',amount:'2'}]]
  assert.deepEqual((await a.reserve('1','a',any)).lines,any[0])
  assert.deepEqual((await a.reserve('2','a',any)).lines,any[1])
  assert.deepEqual(await a.reserve('3','a',any),no('over_limit'))
  await a.release('2','a')
  await a.reserve('4','a','1')
  // `calls` has room again and `spend` does not. Neither may be held.
  assert.deepEqual(await a.reserve('5','a',any),no('over_limit'))
  const state=await a.read()
  assert.deepEqual([used(state,'calls'),used(state),used(state,'free')],[['0','0'],['0','1'],['0','1']])
})

test('amounts beyond 2^53 are exact, and lowering a limit keeps what was used',async()=>{
  const big='99999999999999999999999999999999999999'
  const a=await open('large',big)
  await a.reserve('1','a','99999999999999999999999999999999999998')
  assert.deepEqual(await a.reserve('2','a','2'),no('over_limit'))
  await a.reserve('3','a','1')
  await a.commit('3','a','1')
  await a.meter('spend','0')
  assert.deepEqual(await a.reserve('4','a','0'),no('over_limit'))
  // The hold was granted before the limit fell.
  assert.equal((await a.commit('1','a','99999999999999999999999999999999999998')).ok,true)
  assert.deepEqual(used(await a.read()),[big,'0'])
})

test('malformed input is refused on both faces',async()=>{
  const a=await open('input')
  for (const amount of ['-1','1.5','01',1,'',null,'1e3',' 1','9'.repeat(39)]) {
    assert.deepEqual(await a.reserve('r','a',[[{meter:'spend',amount:amount as string}]]),no('invalid_request'))
  }
  const line={meter:'spend',amount:'1'}
  const bad:object[]=[{anyOf:[]},{anyOf:[[]]},{anyOf:[[line,line]]},{anyOf:Array(9).fill([line])},
    {anyOf:[['a','b','c','d','e'].map(meter=>({meter,amount:'1'}))]},{anyOf:[[{...line,note:'x'}]]},
    {ttlMs:0},{ttlMs:3_600_001},{ttlMs:'1'},{requestHash:'x'},{id:''},{id:'x'.repeat(257)},{id:'a\nb'},{id:'\ud800'},
    {attempt:undefined},{extra:1},{lines:[line]},{grant:['key_1']}]
  for (const change of bad) assert.deepEqual(await a.reserve('r','a','1',change),no('invalid_request'),JSON.stringify(change))
  for (const change of [{result:'different'},{result:'x'.repeat(64*1024+1),resultHash:sha256('x'.repeat(64*1024+1))}]) {
    assert.deepEqual(await a.commit('r','a','1',change),no('invalid_request'))
  }
  assert.deepEqual(await a.meter('m','1',{period:'day',from:1}),no('invalid_request'))
  for (const where of [{...at,ns:'a b'},{...at,tenant:''},{...at,extra:1},{tenant:'studio'},null]) {
    assert.deepEqual(await dev.send('read',where as any,{}),no('invalid_request'))
    assert.deepEqual(await dev.bound('FULL','read',where),no('invalid_request'))
  }
  assert.deepEqual(await dev.bound('FULL','reserve',at,{id:'r'}),no('invalid_request'))
  for (const expect of [{epoch:1,seq:'1'},{seq:'1',digest:'0'.repeat(64)},{epoch:1,seq:'01',digest:'0'.repeat(64)},'1:1']) {
    assert.deepEqual(await dev.send('move',at,{epoch:1,expect} as any),no('invalid_request'))
  }
  const own=JSON.stringify({at,body:{}})
  assert.equal((await dev.post('/v1/read',own.replace('"body":{}','"body":{"__proto__":1}'))).status,400)
  assert.equal((await dev.post('/v1/read',own.replace('}}','},"more":1}'))).status,400)
  assert.equal((await dev.post('/v1/read','{')).status,400)
  assert.equal((await dev.post('/v1/read',own,{'content-type':'text/plain'})).status,400)
  assert.equal((await dev.post('/v1/read',' '.repeat(600*1024))).status,413)
  assert.equal((await dev.post('/v1/constructor',own)).status,404)
})

test('a caller reaches only its own env, tenants and calls',async()=>{
  const a=await open('roles')
  const own=JSON.stringify({at:a.where,body:{}})
  for (const authorization of ['','Bearer '+crypto.randomUUID(),'Bearer constructor','Bearer '+dev.keys.ops+' x']) {
    assert.equal((await dev.post('/v1/read',own,{authorization})).status,401)
  }
  assert.equal((await dev.as('use')('read',a.where,{})).ok,true)
  const refused:[string,string,object][]=[['use','putGrant',{id:'x',grant:'g',operations:[],expiresAt:null}],
    ['use','history',{after:'0:0',limit:1}],['manage','export',{epoch:1,after:'0:0',limit:1}],['manage','move',{epoch:1}]]
  for (const [who,call,body] of refused) assert.deepEqual(await dev.as(who)(call as 'read',a.where,body as any),no('forbidden'))
  assert.deepEqual(await dev.as('other')('read',a.where,{}),no('forbidden'))
  assert.deepEqual(await dev.send('read',{...a.where,env:'live'},{}),no('forbidden'))
  // Service bindings: props decide, and missing or odd props decide nothing.
  assert.equal((await dev.bound('STUDIO','read',a.where)).ok,true)
  assert.deepEqual(await dev.bound('STUDIO','read',{...at,tenant:'other'}),no('forbidden'))
  assert.deepEqual(await dev.bound('STUDIO','revokeGrant',a.where,{id:'x',grant:'key_1'}),no('forbidden'))
  for (const binding of ['NONE','ODD','LIVE']) assert.deepEqual(await dev.bound(binding,'read',a.where),no('forbidden'))
  assert.deepEqual(await dev.bound('LIVE','read',{...a.where,env:'live'}),no('forbidden'))
})

test('accounts stay apart, whatever their names contain',async()=>{
  const names=[['studio','careers.example','a'],['other','careers.example','a'],['studio','careers.example/a',''+'a'],['studio','careers.example','a","b'],
    ['studio','careers.example","a','b'],['studio','careers.example','a/b'],['studio','careers.example/a','b'],['studio','careers.example','a\u0301'],
    ['studio','careers.example','\u00e1'],['studio','careers.example','A'],['studio','careers.example','a:1'],['studio','careers.example','a%22']]
  const places=names.map(([tenant,ns,account])=>({tenant,ns,account,env:'test'}))
  assert.equal(new Set(places.flatMap(p=>[objectName(p,1),objectName(p,2)])).size,names.length*2)
  for (const [i,place] of places.entries()) {
    const a=account(dev.send,place)
    assert.equal((await a.grant('key_'+i)).ok,true)
    await a.meter('spend',String(i))
  }
  for (const [i,place] of places.entries()) {
    const state=await account(dev.send,place).read()
    assert.deepEqual(state.grants.map((g:any)=>g.grant),['key_'+i])
    assert.equal(state.meters[0].limit,String(i))
  }
  // Tenant A's key means nothing in tenant B's account.
  assert.deepEqual(await account(dev.send,places[1]).reserve('x','a','1',{grant:'key_0'}),no('no_grant'))
})

test('history is one verified chain without results, and a lagging copy blocks nobody',async()=>{
  const a=await open('history')
  await a.reserve('r','a')
  await a.commit('r','a','1',{result:'answer'})
  const rows=await a.journal()
  let prev=ZERO
  for (const row of rows) {
    verifyVersion(row)
    assert.equal(row.prev,prev)
    prev=row.digest
  }
  assert.doesNotMatch(JSON.stringify(rows),/"answer\\?"/)
  assert.equal(rows.at(-1).data.includes(answerHash),true)
  assert.equal((await a.read()).pending,4)
  const through='1:3'
  assert.deepEqual(await dev.send('copied',a.where,{through,digest:rows[3].digest}),no('invalid_request'))
  assert.deepEqual(await dev.send('copied',a.where,{through:'1:9',digest:rows[3].digest}),no('invalid_request'))
  assert.deepEqual(await dev.send('copied',a.where,{through,digest:rows[2].digest}),{ok:true,pending:1})
  assert.equal((await a.read()).pending,1)
  assert.deepEqual(await dev.send('history',a.where,{after:'1:99',limit:1}),no('invalid_request'))
})
