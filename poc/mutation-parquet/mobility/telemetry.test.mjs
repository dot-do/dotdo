import test from 'node:test'
import assert from 'node:assert/strict'
import snippet from './colo-snippet.mjs'
import { activity } from './telemetry.mjs'

test('dedicated probe exposes only the serving colo, disables caching and rejects metadata in the URL',async()=>{
  const req={url:'https://probe.invalid/v1/colo',method:'GET',cf:{colo:'MAD',country:'ES'}}
  const result=await snippet.fetch(req)
  assert.deepEqual(await result.json(),{colo:'MAD'})
  assert.match(result.headers.get('cache-control'),/no-store/)
  assert.equal((await snippet.fetch({...req,url:req.url+'?object=secret'})).status,404)
  assert.equal((await snippet.fetch({...req,method:'POST'})).status,404)
  assert.equal((await snippet.fetch({...req,cf:{}})).status,503)
})

test('private DO metadata stays off the public path and separates wakes, activity and owner changes',async()=>{
  const sent=[]
  let t=0
  const config={binding:{send:async batch=>sent.push(...batch)},key:'test-only-secret',epoch:1,
    scope:'private-domain/main/private-id',physical:'physical-1',now:()=>t}
  const first=activity(config)
  await first.flush('wake','MAD')
  for(let i=0;i<999;i++)assert.equal(first.record({write:i<4}),false)
  assert.equal(await first.flush('activity'),false)
  t=60000
  assert.equal(first.record({failed:true}),true)
  assert.deepEqual(await Promise.all([first.flush('activity'),first.flush('activity')]),[true,false])
  await activity(config).flush('wake','LHR')
  await activity({...config,epoch:2,physical:'physical-2'}).flush('demand','LHR')
  assert.equal(new Set(sent.map(e=>e.id)).size,4)
  assert.equal(new Set(sent.map(e=>e.object_tag)).size,1)
  assert.equal(sent[0].owner_tag,sent[2].owner_tag)
  assert.notEqual(sent[0].owner_tag,sent[3].owner_tag)
  assert.deepEqual([sent[1].requests,sent[1].write_attempts,sent[1].errors],[1000,4,1])
  assert.doesNotMatch(JSON.stringify(sent),/private-domain|private-id|physical-|test-only-secret/)
  assert.equal(await activity({...config,binding:{send:async()=>{throw Error('offline')}}}).flush('wake'),false)
})
