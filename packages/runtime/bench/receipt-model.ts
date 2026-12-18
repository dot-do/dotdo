// Offline R1 sensitivity check. Only the six recorded SQLite files qualify.
// No trial replay, hypothetical publication, or change to interruption timing.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFile,readdir} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'

type IO={reads:number,bytes:number,putAttempts:number,putBytes:number}
type Projection={coordinator:IO,partitions:IO[]}
type Cut={at:number,observed:number,delta:number,repairing:boolean,final:boolean}
type Position={idx:number,commitMs:number,received:number,queryMs:number}
type Run={id:string,pair:number,candidate:boolean,dbSha256:string,pass:boolean,verified:number,
  p99Ms:number,httpAttempts:number,ownerWrites:number,registryWrites:number,queryReads:number,
  queryBytes:number,publication:Omit<IO,'bytes'> & {publications:number}}
const campaign='receipt-1797526791156'
const summary=join(import.meta.dirname,'../../../poc/mutation-parquet/handoff/evidence',campaign+'.json')
const sum=(xs:number[])=>xs.reduce((a,b)=>a+b,0)
const latency=(r:Position)=>r.queryMs-r.commitMs
const blank=()=>({attempts:0,http:0,ownerWrites:0,registryWrites:0,polls:0,status:0,historyPages:0,
  archiveLists:0,archiveReads:0,archiveBytes:0,duplicates:0,queryReads:0,queryBytes:0,
  publications:0,reads:0,bytes:0,putAttempts:0,putBytes:0})
type Totals=ReturnType<typeof blank>

function measure(db:DatabaseSync,run:Run,totals:Totals) {
  const events=(kind:string)=>db.prepare('SELECT at,value FROM events WHERE kind=? ORDER BY rowid').all(kind)
    .map(row=>({...JSON.parse(String(row.value)),at:row.at}))
  const [result]=events('result')
  assert(result.id===run.id && result.campaignId===campaign && run.pass && result.pass)
  assert(run.verified===60 && result.verified===60 && result.meters.queryReads===run.queryReads)
  const rows=db.prepare('SELECT idx,commitMs,received,queryMs FROM journal JOIN arrivals USING(idx) ORDER BY idx')
    .all() as Position[]
  assert.equal(rows.length,60)
  const ranked=rows.map(latency).sort((a,b)=>a-b)
  assert.equal(ranked[59],run.p99Ms)
  const cuts:Cut[]=events('cut')
  const projections:Projection[]=events('projection')
  assert.equal(projections.length,cuts.length+1) // includes warm-up
  const work=projections.map(p=>[p.coordinator,...p.partitions])
  totals.publications+=work.length
  for (const key of ['reads','bytes','putAttempts','putBytes'] as const) {
    const value=sum(work.flat().map(io=>io[key]))
    if (key!=='bytes') assert.equal(value,run.publication[key])
    totals[key]+=value
  }
  totals.http+=run.httpAttempts
  for (const key of ['ownerWrites','registryWrites','queryReads','queryBytes'] as const) totals[key]+=run[key]
  for (const key of ['attempts','polls','status','historyPages','archiveLists','archiveReads','archiveBytes','duplicates'] as const)
    totals[key]+=result.meters[key]
  const observed={pair:run.pair,candidate:run.candidate,p50:ranked[29],p95:ranked[56],p99:ranked[59],
    secondWorst:ranked[58],pending:result.oldestPendingMs}
  const repair=cuts.filter(c=>c.repairing)
  assert.equal(repair.length,1)
  assert(rows.some(r=>latency(r)===run.p99Ms && r.queryMs===repair[0].observed))
  if (!run.candidate) return observed

  const {hints,receiptPolls,watchdogPolls,mergedHints}=result.meters
  assert.deepEqual([hints,receiptPolls,watchdogPolls,mergedHints],[60,60,0,0])
  assert.equal(events('interruption').length,1)
  assert.equal(repair[0].delta,2)
  const ordinary=cuts.filter(c=>c.delta===1 && !c.repairing && !c.final)
  assert.equal(ordinary.length,58)
  const ends=new Map(ordinary.map(c=>[c.observed,c.at]))
  const pairs=rows.slice(0,-1).filter((r,i)=>ends.has(r.queryMs) && ends.has(rows[i+1].queryMs))
  const pairFloor=Math.min(...pairs.map(r=>rows[r.idx+1].received-r.commitMs))
  const slack=Math.min(...pairs.map(r=>rows[r.idx+1].received-ends.get(r.queryMs)!))
  // Each eliminated ordinary poll requires another acknowledgement. The
  // earliest possible merged answer is no earlier than that acknowledgement.
  assert(pairFloor>100 && slack>250)
  const fixedSlow=rows.filter(r=>r.queryMs===repair[0].observed && latency(r)>100).length
  const removable=rows.length-Math.ceil(.95*rows.length)-fixedSlow
  const puts=cuts.map((cut,i)=>ends.has(cut.observed)?sum(work[i+1].map(io=>io.putAttempts)):0)
  const optimisticPuts=sum(puts.sort((a,b)=>b-a).slice(0,removable))
  return {...observed,pairFloor,slack,removable,optimisticPuts}
}

async function main() {
  const {runs}:{runs:Run[]}=JSON.parse(await readFile(summary,'utf8'))
  assert.deepEqual(runs.map(r=>String(r.pair)+Number(r.candidate)).sort(),['10','11','20','21','30','31'])
  const entries=await readdir(tmpdir())
  const control=blank(),candidate=blank(),trials=[]
  for (const run of runs) {
    const dirs=entries.filter(name=>name.startsWith('dotdo-window-'+run.id+'-'))
    assert.equal(dirs.length,1,'expected one matching retained private R1 trial')
    const path=join(tmpdir(),dirs[0],'evidence.sqlite')
    assert.equal(createHash('sha256').update(await readFile(path)).digest('hex'),run.dbSha256)
    const db=new DatabaseSync(path,{readOnly:true})
    try { trials.push(measure(db,run,run.candidate?candidate:control)) }
    finally { db.close() }
  }
  const savedGets=control.reads+control.queryReads-candidate.reads-candidate.queryReads
  const extraPuts=candidate.putAttempts-control.putAttempts
  console.log(JSON.stringify({trials,control,candidate,savedGets,extraPuts,breakEven:savedGets/extraPuts},null,2))
}

if (import.meta.main) await main()
