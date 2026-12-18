import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {copyFileSync,cpSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

test('release audit detects inconsistent custody, switch order, phase and pairing claims',t=>{
  const dir=mkdtempSync(join(tmpdir(),'offline-release-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const evidence=join(dir,'evidence')
  cpSync(join(import.meta.dirname,'evidence'),evidence,{recursive:true})
  const script=join(dir,'release-audit.ts')
  copyFileSync(join(import.meta.dirname,'release-audit.ts'),script)
  const run=()=>spawnSync(process.execPath,[script,'--full'],{encoding:'utf8',timeout:10000})
  const first=run()
  assert.equal(first.status,0)
  const report=JSON.parse(first.stdout)
  assert(!report.certified10x && report.allInUSD===null && report.invoiceUSD===null)
  assert(!report.localRepeat.scored && report.localRepeat.arms.length===6)
  assert.equal(report.localRepeat.query.p99.median,1224/115)
  assert.equal(report.servingPilots,report.settled.length)
  assert(report.topology.some((m:{completeCoverage:boolean})=>m.completeCoverage))
  assert(report.topology.some((m:{matched:number})=>m.matched===0))
  assert(report.windows.some((w:{pass:boolean,exact:boolean})=>w.exact && !w.pass))
  // Only the fields deliberately corrupted by each negative test.
  type PilotEvent={stage:string,details:{
    shadows:unknown[],owners:{pending?:number}[],proof:{files:{key:string}[]},absent:string,noReply:Record<string,number>
  }}
  type Fixtures={
    pilot:{inventory:{cleanup:{bucket:boolean}},events:PilotEvent[]}
    matrix:{runs:{coverage:{phasesByOwner:{delete:{min:number}}}}[]}
    receipt:{plan:{candidateFirst:boolean,archiveMode:string},runs:{
      dbSha256:string,pass:boolean,archiveInventory:{hashBarriers:number},childSignal:string|null
    }[]}
    latency:{description:{p95:{ratio:number}},measured:{p50:number}[]}
    inventory:{summary:{wallMs:{p95:number}}[],runs:{statBarriers:number}[]}
    query:{series:{blocks:number[][][],windowSha256:string}[]}
    overlap:{measurement:{pending:{p95:number},commitToQuery:{p50:number}}}
    live:{partial:boolean}
    window:{controllerSHA256:string,independent:{verified:number,replay:{positions:number},timings:{commitToQuery:{p95:number}}}}
    aborted:{admitted:number}
  }
  function reject<K extends keyof Fixtures>(name:`${K}-${string}`,change:(x:Fixtures[K])=>void) {
    const path=join(evidence,name+'.json')
    const original=readFileSync(path)
    const data=JSON.parse(original.toString())
    change(data)
    writeFileSync(path,JSON.stringify(data))
    const result=run()
    assert.equal(result.status,1,name)
    assert.match(result.stderr,/AssertionError/,name)
    writeFileSync(path,original)
  }
  reject('pilot-1797537215247',p=>{p.inventory.cleanup.bucket=false})
  reject('pilot-1797537215247',p=>{
    const i=p.events.findIndex((e:{stage:string})=>e.stage==='replacement cut checked with rollback active')
    assert(i>0)
    p.events.splice(i+1,0,...p.events.splice(i,1))
  })
  reject('matrix-1797537250123',m=>{m.runs.at(-1)!.coverage.phasesByOwner.delete.min=1})
  reject('receipt-1797528302072',p=>{p.runs[1].dbSha256=p.runs[0].dbSha256})
  reject('latency-1797537737311',l=>{l.description.p95.ratio*=2})
  reject('latency-1797528302072',l=>{l.measured[1].p50++})
  reject('receipt-1797560032387',r=>{r.plan.candidateFirst=true})
  reject('receipt-1797560032387',r=>{r.plan.archiveMode='lanes4'})
  reject('inventory-width-3fedc3ce',s=>{s.summary[2].wallMs.p95--})
  reject('inventory-width-3fedc3ce',s=>{s.runs[2].statBarriers--})
  reject('query-series',q=>{q.series[2].blocks[3][0][1]--})
  reject('query-series',q=>{q.series[4].windowSha256=q.series[5].windowSha256})
  reject('overlap-w7',o=>{o.measurement.pending.p95--})
  reject('overlap-w6',o=>{o.measurement.commitToQuery.p50++})
  reject('receipt-1797552212037',r=>{r.runs[0].pass=true})
  reject('live-1797540058157',l=>{l.partial=false})
  reject('window-h19',w=>{w.independent.replay.positions--})
  reject('window-h19',w=>{w.independent.timings.commitToQuery.p95--})
  reject('window-h18',w=>{w.controllerSHA256='a'.repeat(64)})
  reject('receipt-1797549457798',r=>{r.runs[0].archiveInventory.hashBarriers--})
  reject('receipt-1797549457798',r=>{r.runs[1].childSignal='SIGTERM'})
  reject('pilot-1797549712849',p=>{p.events.at(-2)!.details.shadows.pop()})
  reject('pilot-1797550947083',p=>{
    const m=p.events.find((e:{stage:string})=>e.stage==='managed copy confirmed while original withheld')
    assert(m)
    delete m.details.owners[0].pending
  })
  reject('pilot-1797550947083',p=>{
    const m=p.events.find((e:{stage:string})=>e.stage==='managed copy confirmed while original withheld')
    assert(m)
    m.details.proof.files.at(-1)!.key=m.details.absent
  })
  reject('window-h10',w=>{w.independent.verified--})
  reject('aborted-1797538728981',a=>{a.admitted=131})
  reject('pilot-1797538113596',p=>{
    const o=p.events.find((e:{stage:string})=>e.stage==='transport observations')
    assert(o)
    o.details.noReply={'mutate-socket':1}
  })
  assert.equal(run().stdout,first.stdout)
})
