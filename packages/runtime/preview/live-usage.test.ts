import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {chmodSync,mkdtempSync,readFileSync,readdirSync,rmSync,statSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test,type TestContext} from 'node:test'
import {admission} from './limits.ts'
import {cadenceBinding} from './wire.ts'
import {liveUsage} from './live-usage.ts'

const digest=(s:string)=>createHash('sha256').update(s).digest('hex')
const iso=(t:number)=>new Date(t).toISOString()
const seed='abcdef0123456789abcdef01',script='dotdo-trial-'+seed
const sums={requests:753,errors:1,cpuTimeUs:109873.125}
const row={dimensions:{scriptName:script},sum:sums}
const graph=(r:unknown[])=>({data:{viewer:{accounts:[{r}]}}})
const bearer='synthetic-private-token',account='synthetic-private-account'
const ignored='provider-diagnostic-private'
const reply=JSON.stringify({...graph([row]),extensions:{ignored}})

function fixture(t:TestContext) {
  const root=mkdtempSync(join(tmpdir(),'dotdo-fake-live-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const profile=admission(3600)
  const begin=1800000000000,start=begin+2000,ready=begin+35000,now=ready+45*60000
  const rev={dotdo:'1'.repeat(40),primitives:'2'.repeat(40),driver:digest('d'),sustained:digest('s'),
    runner:digest('r'),cadence:'every-eligible-v1',bundle:digest('b'),wire:digest('w'),
    checker:digest('c'),frontiers:digest('f'),cadenceSha256:''}
  rev.cadenceSha256=cadenceBinding(rev)
  const pilot={...profile,dotdo:rev.dotdo,primitives:rev.primitives,started:iso(begin),
    scenario:'endurance-compact',campaignId:'test-hour',events:[
      {time:iso(begin+100),stage:'started',details:{limits:profile.limits}},
      {time:iso(ready),stage:'preview ready',details:{name:script,revision:rev}}]}
  const created:Record<string,unknown>={bucket:{name:script,created:iso(start+1000)},worker:{name:script}}
  for(const kind of ['queue','dlq','streams','sinks','pipelines']) {
    const name=['queue','dlq'].includes(kind)?script+'-'+kind:'dd_'+seed+'_'+kind
    created[kind]={name,id:digest(kind).slice(0,32)}
  }
  const inv={account:'Semantics.dev',seed,profile:'endurance',started:iso(start),
    expires:begin+profile.limits.seconds*1000,hourlyCalls:[start+1000,ready,now-8000],
    counts:{peakRolls:4},requests:3,bytesRead:4512,namespaces:['a','b','c'].map(k=>k.repeat(32)),
    created,cleanup:{},failures:[],events:[
      iso(ready-50)+' authenticated preview reachable, anonymous 403, bundle '+rev.bundle,
      iso(now-5000)+' inventory page 1 count 4 inbox']}
  const pilotPath=join(root,'dotdo-pilot-'+begin+'.json'),invPath=join(root,'dotdo-preview-'+seed+'.json')
  const save=()=>{
    writeFileSync(pilotPath,JSON.stringify(pilot),{mode:0o600})
    writeFileSync(invPath,JSON.stringify(inv),{mode:0o600})
  }
  save()
  const calls:{url:string,init:RequestInit}[]=[]
  const options={sessions:0,now,async response(){return new Response(reply)},beforeAuth:()=>{}}
  const args=['--semantics',seed,String(begin)]
  const run=(input=args)=>liveUsage(input,{root,now:()=>options.now,
    async session(){
      options.sessions++
      options.beforeAuth()
      return {token:bearer,account}
    },
    async send(url,init) {
      calls.push({url:String(url),init:init!})
      return options.response()
    }})
  const dir=join(root,'dotdo-live-usage-'+digest(script))
  return {run,args,dir,save,calls,root,pilot,inv,options,pilotPath,invPath,ready,now}
}

test('only a single completed refresh is eligible for a live reading',async t=>{
  for(const state of [401,429,'refreshed']) {
    const f=fixture(t)
    f.inv.events.splice(1,0,iso(f.now-12000)+' control plane HTTP '+(state==='refreshed'?401:state))
    if(state==='refreshed')f.inv.events.splice(2,0,iso(f.now-11000)+' control plane session refreshed in 1000 ms')
    f.save()
    if(state==='refreshed')await f.run()
    else await assert.rejects(f.run())
    assert.equal(f.calls.length,state==='refreshed'?1:0)
  }
})

test('one concurrent caller wins the private claim and only the active script is queried',async t=>{
  const f=fixture(t)
  const both=await Promise.allSettled([f.run(),f.run()])
  assert.equal(both.filter(r=>r.status==='fulfilled').length,1)
  assert.equal(f.options.sessions,1)
  assert.equal(f.calls.length,1)
  const {url,init}=f.calls[0]
  assert.equal(url,'https://api.cloudflare.com/client/v4/graphql')
  assert.equal(init.method,'POST')
  assert.equal(init.redirect,'error')
  assert(init.signal instanceof AbortSignal)
  assert.equal(new Headers(init.headers).get('authorization'),'Bearer '+bearer)
  const {query,variables}=JSON.parse(String(init.body))
  assert.equal(variables.a,account)
  assert.equal(variables.s,iso(Math.ceil(f.ready/60000)*60000))
  assert.equal(variables.u,iso(Math.floor((f.now-1000)/60000)*60000))
  assert(query.includes('workersInvocationsAdaptive(limit:2,filter:{datetime_geq:$s,datetime_lt:$u,scriptName:"'+script+'"}'))
  assert.equal(query.match(/workersInvocationsAdaptive/g).length,1)
  assert(!query.includes('mutation'))
  assert.equal(statSync(f.dir).mode&0o777,0o700)
  assert.deepEqual(readdirSync(f.dir).sort(),['claim.json','result.json'])
  for(const file of readdirSync(f.dir)) {
    const path=join(f.dir,file)
    assert.equal(statSync(path).mode&0o777,0o600)
    const text=readFileSync(path,'utf8')
    for(const sensitive of [seed,ignored,bearer,account,'workersInvocationsAdaptive',f.root])
      assert(!text.includes(sensitive))
  }
  const result=JSON.parse(readFileSync(join(f.dir,'result.json'),'utf8'))
  assert.deepEqual(result.sums,sums)
  assert.equal(result.partial,true)
  assert.equal(result.scoreEligible,false)
  assert.equal(result.status,'observed')
  assert.equal(result.requests,1)
  assert.equal(result.querySHA256,digest(query))
  assert.equal(result.responseSHA256,digest(reply))
  assert.equal(result.pilotSHA256,digest(readFileSync(f.pilotPath,'utf8')))
  assert.equal(result.inventorySHA256,digest(readFileSync(f.invPath,'utf8')))
})

test('invalid, unowned, stale, or closed windows never reach access or consume the claim',async t=>{
  const f=fixture(t)
  const alter=(patch:object)=>writeFileSync(f.invPath,JSON.stringify({...f.inv,...patch}))
  for(const patch of [{account:'elsewhere'},{profile:'other'},{verified:iso(f.now)},{seed:'0'.repeat(24)},
    {requests:6},{blockedUntil:f.now+10000},{counts:{...f.inv.counts,beforeCleanup:3}},
    {cleanup:{worker:true}},{failures:['failed']},{expires:f.now-1},{events:f.inv.events.slice(0,1)},
    {created:{...f.inv.created,worker:{name:'other'}}},{namespaces:[]},
    {events:[f.inv.events[0],iso(f.now-100000)+' inventory page 1 count 4 inbox']}]) {
    alter(patch)
    await assert.rejects(f.run())
  }
  f.save()
  await assert.rejects(f.run(['--other',...f.args.slice(1)]))
  await assert.rejects(f.run([...f.args,'extra']))
  await assert.rejects(f.run(['--semantics','../other',f.args[2]]))
  chmodSync(f.invPath,0o644)
  await assert.rejects(f.run())
  chmodSync(f.invPath,0o600)
  for(const patch of [{...admission(120)},{started:iso(f.now)},{scenario:'other'},
    {events:f.pilot.events.concat(f.pilot.events[0])},{dotdo:'f'.repeat(40)}]) {
    writeFileSync(f.pilotPath,JSON.stringify({...f.pilot,...patch}))
    await assert.rejects(f.run())
  }
  f.save()
  f.options.now=f.inv.expires+1
  await assert.rejects(f.run())
  assert.equal(f.options.sessions,0)
  assert.equal(f.calls.length,0)
  assert.equal(readdirSync(f.root).length,2)
})

test('a teardown or auth failure during acquisition prevents dispatch and consumes the reservation',async t=>{
  for(const denied of [true,false]) {
    const f=fixture(t)
    f.options.beforeAuth=()=>{
      if(denied)throw Error(bearer)
      Object.assign(f.inv.counts,{beforeCleanup:3})
      f.save()
    }
    const result=await f.run()
    assert.equal(result.status,'unavailable')
    assert.equal(result.requests,0)
    assert.equal(result.sums,null)
    assert(!JSON.stringify(result).includes(bearer))
    assert.equal(f.calls.length,0)
    await assert.rejects(f.run())
    assert.equal(f.options.sessions,1)
  }
})

test('refusals, missing rows, malformed responses and oversize bodies remain unpriced and cannot be retried',async t=>{
  const cases:[number,unknown,string][]=[
    [401,ignored,'refused'],[403,ignored,'refused'],[429,ignored,'refused'],[500,ignored,'invalid-response'],
    [200,graph([]),'no-data'],[200,graph([row,row]),'invalid-response'],
    [200,graph([{...row,dimensions:{scriptName:'other'}}]),'invalid-response'],
    [200,graph([{...row,sum:{...sums,cpuTimeUs:-1}}]),'invalid-response'],
    [200,graph([{...row,sum:{...sums,requests:null}}]),'invalid-response'],
    [200,{...graph([row]),errors:[{message:ignored}]},'invalid-response'],
    [200,'z'.repeat(65537),'invalid-response'],[0,null,'request-failed']]
  for(const [status,value,expected] of cases) {
    const f=fixture(t)
    f.options.response=async()=>{
      if(!status)throw Error(ignored)
      return Response.json(value,{status})
    }
    const result=await f.run()
    assert.equal(result.status,expected)
    assert.equal(result.sums,null)
    assert.equal(result.requests,1)
    assert(!JSON.stringify(result).includes(ignored))
    if(!status || typeof value==='string' && value.length>65536)assert.equal(result.responseSHA256,null)
    await assert.rejects(f.run())
    assert.equal(f.options.sessions,1)
    assert.equal(f.calls.length,1)
  }
})
