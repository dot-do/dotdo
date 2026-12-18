import assert from 'node:assert/strict'
import {test,type TestContext} from 'node:test'
import {PublicationTrigger} from '../src/trigger.ts'

function clock(t:TestContext) {
  let now=0
  t.mock.timers.enable({apis:['setTimeout']})
  t.mock.method(performance,'now',()=>now)
  return async (ms:number)=>{
    now+=ms
    t.mock.timers.tick(ms)
    await Promise.resolve()
  }
}
function latch() {
  let release!:()=>void
  const wait=new Promise<void>(resolve=>{release=resolve})
  return {wait,release}
}

test('a burst schedules one poll from its first receipt and resets the watchdog on service',async t=>{
  const tick=clock(t)
  const calls:string[]=[]
  const trigger=new PublicationTrigger({intervalMs:100,coalesceMs:30,poll:async({reason})=>calls.push(reason)})
  assert(trigger.observe())
  await tick(20)
  for (let i=0;i<10000;i++) assert(trigger.observe())
  await tick(9)
  assert.deepEqual(calls,[])
  await tick(1)
  assert.deepEqual(calls,['receipt'])
  await tick(99)
  assert.equal(calls.length,1)
  await tick(1)
  await tick(100)
  await trigger.close()
  assert.deepEqual(calls,['receipt','watchdog','watchdog'])
  assert.deepEqual(trigger.stats,{observations:10001,coalesced:10000,receiptPolls:1,watchdogPolls:2,missedTicks:0})
})

test('a silent writer gets periodic sweeps and a deferred result cannot spin',async t=>{
  const tick=clock(t)
  const calls:string[]=[]
  const trigger=new PublicationTrigger({intervalMs:50,coalesceMs:20,poll:async({reason})=>{
    calls.push(reason)
    return false
  }})
  await tick(50)
  await tick(47)
  assert(trigger.observe())
  await tick(3)
  await tick(20)
  assert.deepEqual(calls,['watchdog','watchdog'])
  await tick(30)
  await trigger.close()
  await tick(500)
  assert.deepEqual(calls,['watchdog','watchdog','watchdog'])
})

test('in-flight acknowledgements and overdue sweeps produce a single follow-up',async t=>{
  const tick=clock(t)
  const gate=latch()
  let active=0,peak=0
  const calls:string[]=[]
  const trigger=new PublicationTrigger({intervalMs:100,poll:async({reason})=>{
    calls.push(reason)
    peak=Math.max(peak,++active)
    if (calls.length===1) await gate.wait
    active--
  }})
  trigger.observe()
  await tick(0)
  assert.equal(active,1)
  for (let i=0;i<100;i++) trigger.observe()
  await tick(250)
  assert.equal(calls.length,1)
  gate.release()
  await Promise.resolve()
  await Promise.resolve()
  await tick(0)
  await trigger.close()
  assert.deepEqual(calls,['receipt','watchdog'])
  assert.equal(peak,1)
  assert.equal(trigger.stats.missedTicks,2)
  assert.equal(trigger.stats.coalesced,99)
})

test('an acknowledgement during a short poll runs before the watchdog deadline',async t=>{
  const tick=clock(t)
  const gate=latch()
  const calls:string[]=[]
  const trigger=new PublicationTrigger({intervalMs:100,coalesceMs:5,poll:async({reason})=>{
    calls.push(reason)
    if (calls.length===1) await gate.wait
  }})
  trigger.observe()
  await tick(5)
  trigger.observe()
  await tick(10)
  assert.equal(calls.length,1)
  gate.release()
  await Promise.resolve()
  await Promise.resolve()
  await tick(0)
  assert.deepEqual(calls,['receipt','receipt'])
  await trigger.close()
})

test('close flushes a coalescing receipt immediately and cancels an idle watchdog',async t=>{
  const tick=clock(t)
  const calls:string[]=[]
  const trigger=new PublicationTrigger({intervalMs:100,coalesceMs:50,poll:async({reason})=>calls.push(reason)})
  trigger.observe()
  trigger.observe()
  await trigger.close()
  await tick(100)
  assert.deepEqual(calls,['receipt'])
  const idle=new PublicationTrigger({intervalMs:10,poll:async()=>assert.fail()})
  await idle.close()
  await tick(100)
  assert.equal(idle.stats.watchdogPolls,0)
})

test('close joins the active poll and drains only receipts accepted before close',async t=>{
  const tick=clock(t)
  const gate=latch()
  const calls:string[]=[]
  const trigger=new PublicationTrigger({intervalMs:10,poll:async({reason})=>{
    calls.push(reason)
    if (calls.length===1) await gate.wait
  }})
  trigger.observe()
  await tick(0)
  trigger.observe()
  trigger.observe()
  assert.equal(trigger.close(),trigger.done)
  assert.equal(trigger.close(),trigger.done)
  assert.equal(trigger.observe(),false)
  await tick(100)
  assert.deepEqual(calls,['receipt'])
  gate.release()
  await trigger.done
  await tick(100)
  assert.deepEqual(calls,['receipt','receipt'])
})

test('a poll failure discards pending receipts and reaches both the monitor and closer',async t=>{
  const tick=clock(t)
  const fault=Error('publication failed')
  const trigger=new PublicationTrigger({intervalMs:10,poll:async()=>{
    trigger.observe()
    throw fault
  }})
  const monitor=assert.rejects(trigger.done,fault)
  await tick(10)
  await monitor
  assert.equal(trigger.observe(),false)
  await assert.rejects(trigger.close(),fault)
  await tick(100)
  assert.equal(trigger.stats.watchdogPolls,1)
  assert.equal(trigger.stats.receiptPolls,0)
})

test('abort propagates cancellation, drops the dirty bit and waits for the in-flight call',async t=>{
  const tick=clock(t)
  const stop=new AbortController()
  const gate=latch()
  const reason=Error('shutdown')
  let signal:AbortSignal|undefined,settled=false
  const trigger=new PublicationTrigger({intervalMs:10,signal:stop.signal,poll:async event=>{
    signal=event.signal
    await gate.wait
    throw Error('secondary failure')
  }})
  const monitor=trigger.done.catch(error=>{ settled=true; return error })
  await tick(10)
  trigger.observe()
  stop.abort(reason)
  assert.equal(signal?.reason,reason)
  assert.equal(trigger.observe(),false)
  await tick(100)
  assert.equal(settled,false)
  gate.release()
  assert.equal(await monitor,reason)
  await assert.rejects(trigger.close(),reason)
  assert.equal(trigger.stats.receiptPolls,0)
  const stopped=new PublicationTrigger({intervalMs:10,signal:stop.signal,poll:async()=>assert.fail()})
  await assert.rejects(stopped.done,reason)
  const pending=new PublicationTrigger({intervalMs:10,poll:async()=>assert.fail()})
  pending.observe()
  pending.abort(reason)
  await assert.rejects(pending.done,reason)
  await tick(100)
  assert.equal(pending.stats.receiptPolls,0)
})

test('reject invalid timer delays before starting any work',()=>{
  const poll=async()=>{}
  for (const intervalMs of [0,-1,1.1,Infinity,NaN,2**31]) {
    assert.throws(()=>new PublicationTrigger({intervalMs,poll}),/invalid_publication_trigger/)
  }
  assert.throws(()=>new PublicationTrigger({intervalMs:1,coalesceMs:-1,poll}),/invalid_publication_trigger/)
})
