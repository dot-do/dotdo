import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {test} from 'node:test'
import {connect} from '../src/client.ts'
import {emptyHttp,matchPolls,type Sample} from './frontiers.ts'
import {PollWitness,cadenceBinding} from './wire.ts'

const sha=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex')
const space={tenant:'synthetic',env:'preview',ns:'window.bench.example',variant:'control',branch:'main'}
const point={...space,owner:'writer-0',seq:'1',digest:'a'.repeat(64),gen:1,epoch:1,obj:'b'.repeat(64)}
const pin={scope:space,heads:[point],commit:'c'.repeat(64)}
const meter={complete:true}

test('witness hashes the actual serialized request, keeps the response readable and links confirmations',async()=>{
  const w=new PollWitness()
  assert.equal(w.begin('/v1/mutate','{}'),undefined)
  assert.throws(()=>w.begin('/v1/sync',null),/poll_body/)
  const client=connect('https://worker.invalid','private-test-key',async (url,init)=>{
    const call=w.begin(new URL(String(url)).pathname,init?.body)!
    call.attempts++
    const response=Response.json({pin,meter})
    await w.finish(call,response)
    return response
  })
  const opts={compact:true,reverse:true,repair:true,failBeforeHead:false,managed:true}
  assert.deepEqual(await client.advance(space,opts),{pin,meter})
  const c=w.calls[0]
  assert.equal(c.bodySha256,sha({scope:space,options:{repair:true,compact:true,reverse:true,failBeforeHead:false,managed:true},meter:true}))
  assert.equal(c.pinSha256,sha(pin))
  assert.equal(c.meterSha256,sha(meter))
  assert(!JSON.stringify(w.calls).includes('private-test-key'))
  const sent=w.now(),sentUTC=Date.now()
  const s:Sample={sent,sentUTC,received:sent,receivedUTC:sentUTC,http:emptyHttp(),kind:'advance',pin,
    status:{receipts:1,pending:0,committed:point,audited:point,delivered:point,published:point}}
  matchPolls([s],[c],[c.sent-4])
  assert.throws(()=>matchPolls([s],[c],[c.sent-8,c.sent-4]),/stale_audit/)
  assert.throws(()=>matchPolls([s],[{...c,received:sent+2}],[]),/poll_sample/)
  assert.throws(()=>matchPolls([s],[{...c,pinSha256:sha({})}],[]),/poll_sample/)
  assert.throws(()=>matchPolls([],w.calls,[]),/poll_count/)
})

test('failed polls retain only the failure class and digest',async()=>{
  const w=new PollWitness()
  for (const [text,kind] of [['injected_publication_failure','interruption'],
    ['unavailable: missing sink intervals','sink-lag'],['private-diagnostic','error']]) {
    const request=w.begin('/v1/sync','{}')!
    const response=new Response(text,{status:409})
    await w.finish(request,response)
    assert.equal(request.kind,kind)
    assert.equal(await response.text(),text)
    assert.equal(request.pinSha256,undefined)
    assert.equal(request.meterSha256,undefined)
    assert(!JSON.stringify(w.calls).includes(text))
  }
})

test('campaign digest covers protocol, Worker, runner, observation and verification sources',()=>{
  const r={cadence:'every-eligible-v1',runner:'a',frontiers:'b',bundle:'c',wire:'d',checker:'e'}
  for (const k of Object.keys(r))
    assert.notEqual(cadenceBinding(r),cadenceBinding({...r,[k]:'x'}))
})
