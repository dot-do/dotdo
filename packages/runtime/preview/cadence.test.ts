import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import test,{type TestContext} from 'node:test'
import {connect} from '../src/client.ts'
import {auditCadence,type WireCall} from './cadence.ts'

const sha=(s:string)=>createHash('sha256').update(s).digest('hex')
const scope={tenant:'synthetic',env:'preview',ns:'window.bench.example',branch:'main',variant:'control'}
const wall=1700000000000,start=wall+1000
const fixed={format:'pipeline',version:3,clock:'utc-endpoints-v1',compactEvery:4,deferredReverseEvery:3,
  intervalMs:15000,offerSeconds:120,maxCalls:600}

// Exercise actual client serialization against an in-memory transport. No runner
// or cloud imports and no trial data. Cases include a no-progress repair, a
// nonfinal post-offer advance, a failed strict drain and a successful retry.
async function fixture(t:TestContext,variant:'compact'|'control'='compact') {
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  db.exec('CREATE TABLE events(at,kind,value); CREATE TABLE samples(mono,utc); CREATE TABLE arrivals(received)')
  const add=db.prepare('INSERT INTO events VALUES(?,?,?)')
  const event=(at:number,kind:string,data:unknown)=>add.run(at,kind,JSON.stringify(data))
  const revision={cadence:'every-eligible-v1'}
  event(wall,'configuration',{scope,variant,fixed,revision})
  db.prepare('INSERT INTO samples VALUES(?,?)').run(wall,wall)
  db.prepare('INSERT INTO arrivals VALUES(?),(?)').run(start+5000,start+70000)
  const calls:WireCall[]=[],bodies:string[]=[]
  let began=wall,kind:WireCall['kind']='ok',attempts=1,bytes=0
  const app=connect('https://fixture.invalid','test',async(url,init)=>{
    const ordinal=calls.length
    const op=new URL(String(url)).pathname==='/v1/sync'?'sync':'advance'
    const body=String(init?.body)
    bodies.push(body)
    bytes+=Buffer.byteLength(body)*attempts
    const sent=began+1,received=began+100
    const pin={commit:sha(String(ordinal)),scope,heads:[]}
    const meter={complete:true,source:{accepted:ordinal}}
    calls.push({ordinal,op,kind,sent,received,sentUTC:sent,receivedUTC:received,attempts,
      bodySha256:sha(body),...(kind==='ok' && {pinSha256:sha(JSON.stringify(pin)),meterSha256:sha(JSON.stringify(meter))})})
    return kind==='ok'?Response.json({pin,meter}):new Response(kind,{status:409})
  })
  const warm=await app.measureSync(scope,{compact:false,reverse:true,repair:false})
  event(wall+130,'projection',warm.meter)
  event(start+1,'offer',{start})
  async function pulse(second:number,compact:boolean,reverse:boolean,repair:boolean,delta:number,
    outcome:WireCall['kind']='ok',final=false) {
    began=start+second*1000
    kind=outcome
    attempts=second===15?2:1
    const failBeforeHead=outcome==='interruption'
    const options={compact,reverse,repair,failBeforeHead}
    const request=final?app.measureSync(scope,options):app.advance(scope,{...options,
      ...(variant==='compact' && !failBeforeHead && {managed:true})})
    if(outcome!=='ok') {
      await assert.rejects(request,new RegExp(outcome))
      event(began+150,outcome,{began,...(!failBeforeHead && {final})})
      return
    }
    const {pin,meter}=await request
    event(began+125,'projection',meter)
    event(began+200,'cut',{began,published:began+130,observed:began+180,delta,accepted:second>=70?2:1,
      target:pin,compact,reverse,repairing:repair && !final,final})
  }
  await pulse(15,false,true,false,1)
  await pulse(30,false,true,false,0)
  await pulse(45,false,false,false,0)
  await pulse(60,true,true,false,0,'interruption')
  await pulse(75,true,true,true,0)
  await pulse(90,true,true,true,1)
  await pulse(105,false,false,false,0)
  await pulse(121,false,true,false,0)
  await pulse(123,true,true,true,0,'sink-lag',true)
  await pulse(139,true,true,true,0,'ok',true)
  const http={requests:80,bytes,retries:1,mutationRetries:0,managedPolls:variant==='compact'?7:0}
  const report={variant,revision,seconds:120,startedAt:new Date(wall).toISOString(),pass:true,exact:true,offerMs:120000,fixed,
    meters:{polls:11,waits:1,repairAttempts:4,missedTicks:0},http,cuts:8,interrupted:start+60110,recovered:start+90180}
  return {db,report,calls,bodies,verify:(trace:unknown=calls)=>auditCadence(db,report,trace)}
}

for(const variant of ['compact','control'] as const) test('exact '+variant+' schedule includes recovery and drain',async t=>{
  const {verify,bodies}=await fixture(t,variant)
  assert.deepEqual(verify(),{managedPolls:variant==='compact'?7:0,polls:11,attempts:12})
  for(const [i,raw] of bodies.entries()) {
    const eligible=[1,2,3,5,6,7,8].includes(i) && variant==='compact'
    assert.equal(JSON.parse(raw).options.managed,eligible?true:undefined)
  }
})

test('reject a swapped, omitted or extraneous override even at the same aggregate count',async t=>{
  const {verify,bodies,calls}=await fixture(t)
  function toggle(i:number) {
    const b=JSON.parse(bodies[i])
    if('managed' in b.options) delete b.options.managed
    else b.options.managed=true
    return sha(JSON.stringify(b))
  }
  for(let i=0;i<calls.length;i++) {
    const copy=structuredClone(calls)
    copy[i].bodySha256=toggle(i)
    assert.throws(()=>verify(copy),/cadence_body/)
  }
  const swapped=structuredClone(calls)
  swapped[4].bodySha256=toggle(4)
  swapped[5].bodySha256=toggle(5)
  assert.throws(()=>verify(swapped),/cadence_body/)
  const changed=structuredClone(calls)
  const repair=JSON.parse(bodies[6])
  repair.options.repair=false
  changed[6].bodySha256=sha(JSON.stringify(repair))
  assert.throws(()=>verify(changed),/cadence_body/)
})

test('reject missing, altered and reordered attempts, replies, times and counts',async t=>{
  const {verify,calls,report}=await fixture(t)
  assert.throws(()=>verify(null),/cadence_count/)
  assert.throws(()=>verify(calls.slice(1)),/cadence_count/)
  for(const change of [
    (c:WireCall[])=>c.reverse(),(c:WireCall[])=>c[1].ordinal++,(c:WireCall[])=>c[1].attempts++,
    (c:WireCall[])=>c[2].kind='error',(c:WireCall[])=>c[3].pinSha256=c[2].pinSha256,
    (c:WireCall[])=>c[4].meterSha256=sha('unexpected'),(c:WireCall[])=>c[9].kind='interruption',
    (c:WireCall[])=>c[0].meterSha256=sha('warmup'),(c:WireCall[])=>c[5].sent-=100,
    (c:WireCall[])=>c[6].receivedUTC+=11,(c:WireCall[])=>c[7].sentUTC+=11,
    (c:WireCall[])=>c[8].op='sync',(c:WireCall[])=>c[10].received+=1000,
  ]) {
    const copy=structuredClone(calls)
    change(copy)
    assert.throws(()=>verify(copy),/cadence_/)
  }
  report.offerMs=122000
  assert.throws(()=>verify(),/cadence_last_advance/)
  report.offerMs=120000
  report.http.managedPolls--
  assert.throws(()=>verify(),/cadence_http/)
  report.http.managedPolls++
  report.revision.cadence='unrecognized-v2'
  assert.throws(()=>verify(),/cadence_profile/)
})
