// Offline attribution only. Keep both timing failures and every verified position.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {createReadStream,existsSync,readFileSync,statSync} from 'node:fs'
import {DatabaseSync} from 'node:sqlite'
import {pathToFileURL} from 'node:url'

const seal={
  w4:'664df21b1b35b06e683a34828b4bbc4985ad549c08a0244377f0c20d40203303',
  w5:'341c42afa0171953dcbfd16df842c156c31ac6809aee84ddf1eb65590f3d7b2c',
}
const [id,path,...extra]=process.argv.slice(2)
assert((id==='w4'||id==='w5') && path && !extra.length,'usage: node bench/w5-attribution.ts w4|w5 evidence.sqlite')
const expected=seal[id]
const proof=JSON.parse(readFileSync(new URL('../../../poc/mutation-parquet/handoff/evidence/window-'+id+'.json',import.meta.url),'utf8')).independent
assert(proof.exact && proof.verified===7200 && proof.owners===1 && proof.evidenceSha256===expected)
function identity() {
  assert(!['-wal','-shm','-journal'].some(s=>existsSync(path+s)),'need a closed snapshot')
  const {dev,ino,size,ctimeNs,mtimeNs}=statSync(path,{bigint:true})
  assert.equal(Number(size),proof.evidenceBytes)
  return {dev,ino,size,ctimeNs,mtimeNs}
}
const before=identity(),hash=createHash('sha256')
for await (const chunk of createReadStream(path)) hash.update(chunk)
assert.equal(hash.digest('hex'),expected,'unexpected evidence SHA-256')
const db=new DatabaseSync(pathToFileURL(path).href+'?immutable=1&mode=ro',{readOnly:true})

type Position={seq:number,lat:number,blocked:number}
type Cut={index:number,managed:boolean,files:number,bytes:number,after:number,begin:number,end:number,
  publish:number,residual:number,read:number,positions:Position[]}
function trace() {
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA cache_size=-8192')
  const objects=db.prepare('SELECT seen,bytes FROM objects ORDER BY seen').all()
  const rows=db.prepare('SELECT seq,commitMs,queryMs,queryUTC,received FROM journal JOIN arrivals USING(idx) ORDER BY seq').all()
  const cuts:Cut[]=[]
  let prev=0,seen=0,files=0,bytes=0,projection:number|undefined
  for (const {at,kind,value} of db.prepare('SELECT at,kind,value FROM events ORDER BY rowid').iterate()) {
    const e=JSON.parse(String(value))
    if (kind==='offer') { prev=e.start; continue }
    if (!prev || kind==='interruption') continue // exclude warmup
    if (kind==='projection') {
      assert(e.complete && projection===undefined)
      projection=e.source.auditMs+e.barrierMs+e.commitMs+e.reverseMs
    }
    if (kind!=='cut') continue
    assert(projection!==undefined && e.audited===seen+e.delta && e.began>=prev)
    const positions:Position[]=[]
    while (seen<e.audited) {
      const row=rows[seen++]
      assert(row.seq===seen && row.queryMs===e.observed && row.queryUTC===e.observedUTC)
      positions.push({seq:seen,lat:e.observedUTC-Number(row.commitMs),blocked:Math.max(0,prev-Number(row.received))})
    }
    const publish=e.published-e.began
    const cut={index:cuts.length+1,managed:id==='w4'||!!e.confirmation,files,bytes,begin:e.began,end:Number(at),
      publish,residual:publish-projection,read:e.observed-e.published,positions,after:files}
    // First observer read is a proxy for availability, never a service-side scan timestamp.
    while (files<objects.length && Number(objects[files].seen)<=cut.end) bytes+=Number(objects[files++].bytes)
    cut.after=files
    cuts.push(cut)
    projection=undefined
    prev=cut.end
  }
  assert(files===objects.length && seen===rows.length && seen===proof.verified && projection===undefined)
  return cuts
}

function pct(values:number[],p=.99) {
  return +values.sort((a,b)=>a-b)[Math.ceil(values.length*p)-1].toFixed(2)
}
function summarize(cuts:Cut[]) {
  const pos=cuts.flatMap(c=>c.positions)
  const late=pos.filter(p=>p.lat>=230)
  return {cuts:cuts.length,n:pos.length,p99:pos.length?pct(pos.map(p=>p.lat)):null,late:late.length,
    priorOverlap230:late.filter(p=>p.blocked>=230).length,
    medianResidual:pct(cuts.map(c=>c.residual),.5),p99Residual:pct(cuts.map(c=>c.residual))}
}
function report(cuts:Cut[]) {
  const all=summarize(cuts)
  assert.equal(all.p99,proof.p99Ms)
  const managed=cuts.filter(c=>c.managed),journal=cuts.filter(c=>!c.managed)
  const sum=(rows:Cut[],f:(c:Cut)=>number)=>rows.reduce((n,c)=>n+f(c),0)
  const visits=sum(managed,c=>c.files),overhead=sum(managed,c=>c.files?1:2)
  const bands=[]
  for (let min=0;min<=managed.at(-1)!.files;min+=500) {
    const group=managed.filter(c=>c.files>=min && c.files<min+500)
    if (group.length) bands.push({min,...summarize(group)})
  }
  // Select by summed residual over contiguous cuts, irrespective of latency or threshold.
  let worst:Cut[]=[],peak=-Infinity
  for(let i=0;i+5<=cuts.length;i++) {
    const group=cuts.slice(i,i+5),total=sum(group,c=>c.residual)
    if (total>peak) {peak=total;worst=group}
  }
  const frozen=pct(cuts.flatMap(c=>c.positions.map(p=>p.lat-(c.managed?c.residual:0))))
  const near=managed.filter(c=>!worst.includes(c) && c.files>=worst[0].files-50 && c.files<=worst[4].files+50)
  const replies=db.prepare('SELECT count(*) AS n FROM arrivals WHERE received BETWEEN ? AND ?')
  const samples=db.prepare('SELECT mono FROM samples WHERE mono BETWEEN ? AND ? ORDER BY mono')
  function activity(c:Cut) {
    const until=c.begin+c.publish
    const times=[c.begin,...samples.all(c.begin,until).map(s=>Number(s.mono)),until]
    const gaps=times.slice(1).map((t,i)=>t-times[i])
    return {replies:replies.get(c.begin,until)!.n,samples:times.length-2,maxSampleGap:Math.round(Math.max(...gaps))}
  }
  return {id,sha256:expected,all,managed:summarize(managed),journalOnly:journal.length?summarize(journal):null,
    maxRead:pct(cuts.map(c=>c.read),1),frozenScheduleP99:frozen,
    onePassEstimate:{visits,memberBytes:sum(managed,c=>c.bytes),listBytes:74*visits+overhead,
      checkpointPairsBytes:150*visits+overhead},bands,
    peakFive:summarize(worst),nearManaged:summarize(near),outsidePeak:summarize(cuts.filter(c=>!worst.includes(c))),
    detail:worst.map(c=>({cut:c.index,managed:c.managed,files:c.files,after:c.after,
      seq:[c.positions[0]?.seq,c.positions.at(-1)?.seq],publish:Math.round(c.publish),residual:Math.round(c.residual),...activity(c)}))}
}
try {
  const result=report(trace())
  assert.deepEqual(identity(),before,'snapshot changed')
  console.log(JSON.stringify(result,null,2))
} finally { db.close() }
