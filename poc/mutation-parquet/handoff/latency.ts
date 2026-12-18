// Remeasure published local receipt pairs from hash-bound SQLite snapshots.
// A per-arm median is descriptive only. No pooling across clocks or durations.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {existsSync,lstatSync,readdirSync,readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {pathToFileURL} from 'node:url'
import {tmpdir} from 'node:os'
import {provenance} from './overlap.ts'

const [campaign,source]=process.argv.slice(2)
assert(process.argv.length<=4 && /^receipt-\d{13}$/.test(campaign))
const evidence=join(import.meta.dirname,'evidence')
const root=source??tmpdir()
const hash=(b:Buffer)=>createHash('sha256').update(b).digest('hex')
const bytes=readFileSync(join(evidence,campaign+'.json'))
const {plan,runs}=JSON.parse(bytes.toString())
assert(plan.campaign===campaign && plan.scored===false && runs.length===2*plan.pairs && [1,3].includes(plan.pairs))
assert(plan.pairs===(plan.seconds===30?3:1) && (plan.candidateFirst===undefined ||
    (plan.candidateFirst===true && plan.archiveMode==='lanes4' && plan.pairs===1)))
const names=readdirSync(root,{withFileTypes:true}).filter(x=>x.isDirectory()).map(x=>x.name)
const seen=new Set<string>()
const auditedBuilds=new Set<string>()
type Sample={id:string,pair:number,candidate:boolean,pass:boolean,clock:number,verified:number,
  dbSha256:string,resultSha256:string,p50:number,p95:number,p99:number,max:number,upperMiddle:number}
const measured:Sample[]=[]
for(const [i,run] of runs.entries()) {
  const {id,dbSha256,resultSha256,pair,candidate,pass,verified}=run
  assert(candidate===(plan.candidateFirst?i===0:i%4===1 || i%4===2) && pair===1+Math.floor(i/2))
  assert(!seen.has(id) && /^[a-z0-9-]+$/.test(id))
  seen.add(id)
  const dirs=names.filter(n=>n.startsWith('dotdo-window-'+id+'-'))
  assert.equal(dirs.length,1,'require one private settled directory per trial')
  const dir=join(root,dirs[0]),path=join(dir,'evidence.sqlite')
  const report=readFileSync(join(dir,'result.json'))
  assert.equal(hash(report),resultSha256)
  const r=JSON.parse(report.toString())
  const clock=r.fixed.version
  assert([2,3].includes(clock) && (clock!==3 || r.fixed.clock==='utc-endpoints-v1'))
  assert(r.id===id && r.sha256===dbSha256 && r.campaignId===campaign && r.exact &&
    r.pass===pass && r.verified===verified && verified===plan.seconds*plan.rate &&
    r.workloadHash===run.workload && run.workload===runs[0].workload &&
    r.revision.bundle===plan.frozen.worker && r.revision.sustained===plan.frozen.sustained)
  assert(r.rate===plan.rate && r.seconds===plan.seconds && r.accepted===verified && r.planned===verified &&
    r.id.startsWith(r.variant+'-') && r.revision.driver===plan.frozen.driver &&
    r.workloadHash===hash(Buffer.from(JSON.stringify(r.fixed))) &&
    (plan.diagnostics?r.revision.stallWitness===plan.frozen.witness && !!r.stalls:!r.stalls))
  if(plan.archiveMode) {
    assert(['lanes','lanes-only','lanes4'].includes(plan.archiveMode))
    const lanes=candidate?(plan.archiveMode==='lanes4'?4:2):1
    const start=Number(id.split('-').at(-1))
    const prior=i?Number(runs[i-1].id.split('-').at(-1)):Number(plan.campaign.slice(8))
    assert(Number.isSafeInteger(start) && start>=prior+(i?plan.seconds*1000:0),'archive arm chronology')
    const version=JSON.stringify(r.revision)
    assert(r.variant===run.variant && r.revision.archiveBinding===run.archiveInventory.bindingSha256 &&
      r.revision.archiveMode===plan.archiveMode && r.revision.archiveLanes===String(lanes) &&
      run.childSignal===null && run.childStatus===(pass?0:1) &&
      !existsSync(join(dir,'result.pending')) && !existsSync(join(dir,'state')))
    if(!auditedBuilds.has(version)) {
      const sources=provenance(r.revision,plan.frozen)
      assert(sources.frozen && sources.changes.length===0 && sources.planHashMismatchesAtChildRefs.length===0)
      auditedBuilds.add(version)
    }
  }
  function sealed() {
    assert(!['-wal','-shm','-journal'].some(s=>existsSync(path+s)))
    const m=lstatSync(path)
    assert(m.isFile() && m.size===r.evidenceBytes && m.size<=1<<30)
    assert.equal(hash(readFileSync(path)),dbSha256)
  }
  sealed()
  const db=new DatabaseSync(pathToFileURL(path).href+'?immutable=1&mode=ro',{readOnly:true})
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON')
    const column=clock===3?'queryUTC':'queryMs'
    const rows=db.prepare('SELECT '+column+'-commitMs AS lat FROM journal '+
      'WHERE raw IS NOT NULL AND idx IS NOT NULL ORDER BY lat').all()
    assert(rows.length===verified && rows.every(r=>typeof r.lat==='number' && Number.isFinite(r.lat) && r.lat>0))
    const at=(p:number)=>Number(rows[Math.ceil(rows.length*p/100)-1].lat)
    const observed={n:rows.length,p50:at(50),p95:at(95),p99:at(99),max:at(100)}
    assert.deepEqual(observed,r.timings.commitToQuery)
    assert.equal(observed.p99,run.p99Ms)
    if(run.p50Ms!==undefined || run.p95Ms!==undefined)assert(observed.p50===run.p50Ms && observed.p95===run.p95Ms)
    measured.push({id,pair,candidate,pass,clock,verified,dbSha256,resultSha256,
      ...observed,upperMiddle:Number(rows[Math.floor(rows.length/2)].lat)})
  } finally {db.close()}
  sealed()
}
assert(measured.every(x=>x.clock===measured[0].clock))
const median=(ns:number[])=>ns.sort((a,b)=>a-b)[Math.floor(ns.length/2)]
const points=['p50','p95','p99'] as const
const description=Object.fromEntries(points.map(key=>{
  const [control,candidate]=[false,true].map(arm=>median(measured.filter(s=>s.candidate===arm).map(s=>s[key])))
  const perPair=Array.from({length:plan.pairs},(_,i)=>{
    const sample=(arm:boolean)=>measured.find(s=>s.pair===i+1 && s.candidate===arm)![key]
    return sample(false)/sample(true)
  })
  assert(control>0 && candidate>0 && perPair.every(v=>Number.isFinite(v) && v>0))
  return [key,{control,candidate,ratio:control/candidate,perPair}]
}))
const out={campaign,receiptSHA256:hash(bytes),seconds:plan.seconds,rate:plan.rate,scored:false,
  allPassed:measured.every(s=>s.pass),measured,description}
const text=JSON.stringify(out,null,2)+'\n'
const output=join(evidence,campaign.replace('receipt-','latency-')+'.json')
if(existsSync(output))assert.equal(readFileSync(output,'utf8'),text)
else writeFileSync(output,text,{flag:'wx'})
console.log(campaign,out.allPassed,description)
