import assert from 'node:assert/strict'
import {test} from 'node:test'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {connect} from '../src/client.ts'
import {posters,start} from '../test/start.ts'
import {windowResponse} from './wire.ts'

const cmd={id:'last',type:'Post',act:'bench-000131',key:'bench-000131',step:0,event:'create',data:'{"v":1}'}
const reset=(code='ECONNRESET')=>new TypeError('fetch failed',{cause:Object.assign(new Error('socket'),{code})})
function counters() {
  const events:string[]=[]
  return {events,before:(i:number)=>{events.push('dispatch '+i)},
    after:(status:number)=>{events.push('http '+status)},
    failure:(kind:string)=>{events.push(kind)},transient:()=>{events.push('transient')}}
}

test('lost reply before headers and after SQLite commit reuses the original authenticated command',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'window-retry-'))
  const dev=await start(dir)
  t.after(async()=>{await dev.close();await rm(dir,{recursive:true,force:true})})
  const stats=counters()
  let original:unknown
  const app=connect(dev.url,dev.token,async(url,init)=>{
    const first=init!.body,deadline=init!.signal
    return windowResponse(url,init!,stats,async (target,options)=>{
      assert.equal(options!.body,first)
      assert.equal(options!.signal,deadline)
      assert.equal(options!.headers,init!.headers)
      const res=await fetch(target,options)
      assert(res.ok)
      if(!original) {
        original=await res.json()
        throw reset('UND_ERR_SOCKET')
      }
      return res
    })
  })
  const receipt=await app.owner(posters,'posters').mutate(cmd,1)
  assert.deepEqual(receipt,original)
  assert.deepEqual(stats.events,['dispatch 0','socket','transient','dispatch 1','http 200'])
  const check=connect(dev.url,dev.token).owner(posters,'posters')
  assert.equal((await check.history()).length,1)
  assert.equal((await check.status()).receipts,1)
  await assert.rejects(check.mutate({...cmd,data:'{}'},1),/idempotency_conflict/)
})

test('the transient response and pre-header socket paths share a two-retry cap',async()=>{
  const c=counters()
  let attempts=0
  const send:typeof fetch=async (url,init)=>windowResponse(url,init!,c,async()=>{
    if(++attempts===1) return new Response('upstream',{status:502,headers:{'content-type':'text/html'}})
    throw reset()
  })
  await assert.rejects(connect('https://example.invalid','private',send).owner(posters,'posters').mutate(cmd),/fetch failed/)
  assert.deepEqual(c.events,['dispatch 0','http 502','transient','dispatch 1','socket','transient','dispatch 2','socket'])
})

test('unknown failures, unsafe actions, refused requests and cancelled deadlines do not retry',async()=>{
  const init:RequestInit={signal:AbortSignal.timeout(30000),method:'POST',redirect:'error',
    body:JSON.stringify({owner:'posters',scope:posters,command:cmd})}
  for(const [op,error,body] of [
    ['advance',reset()],['sync',reset()],['query',reset()],['mutate',reset(),'{}'],
    ['mutate',new TypeError('fetch failed')],['mutate',reset('CERT_HAS_EXPIRED')],
    ['mutate',new DOMException('expired','TimeoutError')]
  ] as const) {
    const c=counters()
    await assert.rejects(windowResponse('https://example.invalid/v1/'+op,{...init,body:body??init.body},c,async()=>{throw error}))
    assert.equal(c.events.filter(k=>k.startsWith('dispatch')).length,1)
  }
  const url='https://example.invalid/v1/mutate'
  for(const status of [401,403,409,429,503]) {
    const c=counters()
    const res=await windowResponse(url,init,c,async()=>new Response('overloaded',{status}))
    assert.equal(res.status,status)
    assert.deepEqual(c.events,['dispatch 0','http '+status])
  }
  const c=counters()
  const controller=new AbortController()
  await assert.rejects(windowResponse(url,{...init,signal:controller.signal},c,async()=>{
    setTimeout(()=>controller.abort(),15)
    throw reset()
  }),{name:'AbortError'})
  assert.deepEqual(c.events,['dispatch 0','socket','transient'])
})
