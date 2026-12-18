import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {once} from 'node:events'
import {receiveSession,startHelper} from './session-process.ts'

// This module never imports or calls the CLI credential helper.
const account='0'.repeat(32)
const fingerprint=createHash('sha256').update(account).digest('hex')
const sample={account,token:'test-only'}
if(process.send && process.argv[2]==='--test-session-child') {
  const workerData=process.argv[3]
  if(workerData==='nested') {
    execFileSync(process.execPath,[import.meta.filename,'--test-session-grandchild'],{stdio:'inherit'})
  }
  if(workerData==='pause' || workerData==='timeout')
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,workerData==='pause'?500:10000)
  if(workerData==='crash') throw Error('must not forward diagnostic body')
  if(workerData!=='missing')process.send(workerData==='empty'?{account,token:''}:sample)
  if(workerData==='duplicate')process.send(sample)
  if(workerData==='bad-exit')process.exitCode=1
  process.disconnect?.()
} else if(process.argv[2]==='--test-session-grandchild') {
  process.stdout.write('ready')
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,8000)
} else {
  const fake=(mode:string,expected=fingerprint)=>receiveSession(startHelper(new URL(import.meta.url),['--test-session-child',mode],{}),expected,mode==='timeout'?200:5000)
  test('synchronous session acquisition does not block the offer clock',async()=>{
    const start=performance.now()
    let ticks=0
    const timer=setInterval(()=>ticks++,25)
    try {
      assert.deepEqual(await fake('pause'),sample)
      assert(performance.now()-start>=500)
      assert(ticks>=5,'no concurrent timer progress')
    } finally { clearInterval(timer) }
  })
  test('timeout ends the private child and its waiting CLI descendant', {timeout:4000},async()=>{
    const child=startHelper(new URL(import.meta.url),['--test-session-child','nested'],{})
    // The CLI holds the output pipe. A surviving descendant would keep it
    // open past the test deadline even if its immediate parent had exited.
    const closed=once(child,'close')
    const [msg]=await once(child.stdout!,'data')
    assert.equal(msg.toString(),'ready')
    await assert.rejects(receiveSession(child,fingerprint,150),{message:'Semantics.dev session unavailable'})
    assert.deepEqual(await closed,[null,'SIGKILL'])
  })
  test('require one reply and clean exit with the pinned account',async()=>{
    for(const mode of ['missing','duplicate','bad-exit','empty','timeout','crash','mismatch']) {
      await assert.rejects(fake(mode,mode==='mismatch'?'f'.repeat(64):fingerprint),
        {message:'Semantics.dev session unavailable'})
    }
  })
}
