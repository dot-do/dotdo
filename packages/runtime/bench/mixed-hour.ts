// Retain a private mixed-operation transcript and print only its digest,
// aggregate limits and counts. No URL, credential, grant or persistent store.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtemp,readFile,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {mixed,verifyOverlap,type MixedProgress} from './mixed.ts'

const hash=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex')
const pct=(samples:number[])=>{
  samples.sort((a,b)=>a-b)
  const nth=(n:number)=>samples[Math.ceil(n*samples.length)-1]
  return {p50:nth(.5),p95:nth(.95),p99:nth(.99),max:nth(1)}
}

async function record(seconds:number) {
  const handles=Number(process.env.DOTDO_ARCHIVE_HANDLES)
  assert(Number.isInteger(handles) && handles>=0 && handles<=8192,'set DOTDO_ARCHIVE_HANDLES explicitly')
  const dir=await mkdtemp(join(tmpdir(),'dotdo-mixed-'))
  const started=new Date().toISOString()
  const mode={mode:0o600,flag:'wx'}
  const harness=hash(await readFile(join(import.meta.dirname,'mixed.ts')))
  const plan={seconds,handles,harness,started,node:process.version}
  await writeFile(join(dir,'plan.json'),JSON.stringify(plan)+'\n',mode)
  console.log(dir)
  let last:MixedProgress|undefined,next=0
  try {
    const report=await mixed(seconds,snapshot=>{
      last=snapshot
      if (snapshot.elapsedMs>=next) {
        console.log(JSON.stringify(snapshot))
        next+=60_000
      }
    })
    verifyOverlap(report)
    assert.equal(report.hot.length,seconds)
    assert.equal(report.sink.unique,seconds+19)
    const path=join(dir,'transcript.json')
    const bytes=Buffer.from(JSON.stringify(report)+'\n')
    await writeFile(path,bytes,mode)
    const actual=await readFile(path)
    assert.equal(hash(bytes),hash(actual))
    verifyOverlap(JSON.parse(actual.toString()))
    const {hot,worker,sink,rate,calls,peakRss,branchCuts,cuts,restarts,witnesses}=report
    const summary={...plan,finished:new Date().toISOString(),pass:true,worker,
      transcript:hash(actual),bytes:actual.length,rate,writes:hot.length,sink,calls,peakRss,branchCuts,
      cuts:cuts.length,restarts,witnesses:witnesses.map(({phase,seq,covered})=>({phase,seq,covered})),
      dispatchSlipMs:pct(hot.map(w=>w.sent-w.due)),dispatchToVerifiedMs:pct(hot.map(w=>w.verified-w.sent))}
    await writeFile(join(dir,'summary.json'),JSON.stringify(summary,null,2)+'\n',mode)
    console.log(JSON.stringify(summary))
  } catch (error) {
    const failure={...plan,finished:new Date().toISOString(),pass:false,last}
    await writeFile(join(dir,'summary.json'),JSON.stringify(failure,null,2)+'\n',mode)
    console.error(JSON.stringify(failure))
    throw error
  }
}

if (import.meta.main) {
  const [mode,length]=process.argv.slice(2)
  assert(process.argv.length===4 && mode==='--local' && ['20','3600'].includes(length))
  await record(Number(length))
}
