// Checks a hosted Test deployment in about a minute. It leaves small synthetic accounts behind.
//   node test/account/hosted.ts <url> [keys.json]
// keys.json: {"keys":{"check-a":"<bearer>","check-b":"<bearer>"}}, each able to operate its own tenant.
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {check as recompute, connect, restore} from '../../src/account/restore.ts'
import {account, answerHash, no, used} from './start.ts'

const url=process.argv[2]
const {keys}=JSON.parse(await readFile(process.argv[3] ?? join(homedir(),'.config/dotdo-test/accounts.json'),'utf8'))
const run=crypto.randomUUID().slice(0,8)
const a=connect(url,keys['check-a']), b=connect(url,keys['check-b'])
const place=(name:string,tenant='check-a')=>({tenant,env:'test',ns:'check.example',account:run+'-'+name})
const open=async(name:string,limit='1000000')=>{
  const where=place(name), me=account(a,where)
  for (const answer of [await me.grant(),await me.grant('key_2'),await me.meter('spend',limit)]) assert.equal(answer.ok,true)
  return {...me,where}
}
const killed=async(call:string,at:object,body:object)=>{
  const res=await fetch(new URL('/v1/'+call,url),{method:'POST',body:JSON.stringify({at,body}),
    headers:{authorization:'Bearer '+keys['check-a'],'content-type':'application/json','x-fault':'after-commit'}})
  assert.equal(res.status,503,await res.text())
}
const passed:string[]=[], times:Record<string,number[]>={reserve:[],commit:[]}
const started=Date.now()
async function check(name:string, work:()=>Promise<void>) {
  try { await work() }
  catch (error) { console.error('FAILED',name); throw error }
  passed.push(name)
}

await check('50 racers for the last unit: one hold',async()=>{
  const me=await open('race','1')
  const answers=await Promise.all(Array.from({length:50},(_,i)=>me.reserve('r'+i,'a')))
  assert.equal(answers.filter(r=>r.ok).length,1)
  // Show every answer: a 401 here means the key secret has not reached all of Cloudflare yet.
  assert.equal(answers.filter(r=>r.reason==='over_limit').length,49,
    JSON.stringify(answers.map(r=>r.ok ? 'held' : r.reason)))
  assert.deepEqual(used(await me.read()),['0','1'])
})
await check('killed after commit, before the reply: replay finds one charge and the result',async()=>{
  const me=await open('kill')
  await me.reserve('r','a')
  const body={id:'r',attempt:'a',lines:[{meter:'spend',amount:'1'}],resultHash:answerHash,result:'answer'}
  await killed('commit',me.where,body)
  const done=await a('commit',me.where,body)
  assert.equal(done.replayed,true)
  const again=await me.reserve('r','b')
  assert.deepEqual([again.state,again.result,again.commit],['committed','answer',done.receipt])
  assert.deepEqual(used(await me.read()),['1','0'])
})
await check('replay with a changed question or amount: id_reused',async()=>{
  const me=await open('changed')
  await me.reserve('r','a')
  assert.deepEqual(await me.reserve('r','a','1',{requestHash:'1'.repeat(64)}),no('id_reused'))
  await me.commit('r','a','1')
  assert.deepEqual(await me.commit('r','a','0'),no('id_reused'))
})
await check('revoked in flight: no charge, and a second key retries',async()=>{
  const me=await open('revoke')
  await me.reserve('r','a')
  await me.revoke()
  assert.deepEqual(await me.commit('r','a'),no('grant_revoked'))
  assert.deepEqual(await me.reserve('r','b'),no('grant_revoked'))
  assert.equal((await me.reserve('r','b','1',{grant:'key_2'})).replayed,false)
  assert.equal((await me.commit('r','b')).ok,true)
  assert.deepEqual(used(await me.read()),['1','0'])
})
await check('expired hold: two new attempts race, one hold, old commit refused',async()=>{
  const me=await open('expire','1')
  await me.reserve('r','a','1',{ttlMs:1000})
  await new Promise(done=>setTimeout(done,1500))
  const answers=await Promise.all([me.reserve('r','b'),me.reserve('r','c')])
  assert.deepEqual(answers.map(r=>r.ok ? 'held' : r.reason).sort(),['held','in_progress'])
  assert.deepEqual(await me.commit('r','a'),no('hold_expired'))
})
await check('tenant A cannot read or use tenant B, in either direction',async()=>{
  const me=await open('mine')
  assert.deepEqual(await b('read',me.where,{}),no('forbidden'))
  assert.deepEqual(await a('read',place('mine','check-b'),{}),no('forbidden'))
  const theirs=account(b,place('mine','check-b'))
  await theirs.meter('spend','5')
  assert.deepEqual(await theirs.reserve('r','a'),no('no_grant'))
})
await check('restore into a new epoch: same receipts, result, balance and journal',async()=>{
  const me=await open('restore')
  await me.reserve('r','a','3')
  const done=await me.commit('r','a','2',{result:'answer'})
  await me.reserve('held','a','5')
  const balances=async()=>{ const {meters,grants,holds}=await me.read(); return {meters,grants,holds} }
  const before=await balances()
  assert.equal((await recompute(a,me.where,1)).equal,true)
  assert.deepEqual(await restore(a,me.where,1),{ok:true,epoch:2})
  assert.equal((await recompute(a,me.where,2)).equal,true)
  assert.deepEqual(await balances(),before)
  assert.deepEqual(await me.commit('r','a','2'),{...done,replayed:true})
  assert.equal((await me.reserve('r','b')).result,'answer')
  assert.equal((await me.commit('held','a','5')).receipt.epoch,2)
  assert.deepEqual(used(await me.read()),['7','0'])
})
const samples=150
await check(samples+' paired reserves and commits, in sequence',async()=>{
  const me=await open('latency')
  await me.read()
  for (let i=0;i<samples;i++) for (const call of ['reserve','commit'] as const) {
    const start=performance.now()
    assert.equal((await me[call]('r'+i,'a')).ok,true)
    times[call].push(performance.now()-start)
  }
  assert.deepEqual(used(await me.read()),[String(samples),'0'])
})
const at=(list:number[],p:number)=>Math.round([...list].sort((x,y)=>x-y)[Math.ceil(list.length*p)-1])
console.log(JSON.stringify({evidence:new URL(url).hostname==='127.0.0.1' ? 'local' : 'Test',seconds:Math.round((Date.now()-started)/1000),passed,
  latencyMs:Object.fromEntries(Object.entries(times).map(([k,v])=>[k,{n:v.length,p50:at(v,.5),p99:at(v,.99)}]))},null,2))
