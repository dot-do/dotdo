// A bounded, read-only estimate from *completed*, single-owner checkpoint cuts.
// No payloads, identities or storage paths are printed. No trial state is changed.
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import type {Answer,Pin,ProjectionMeter} from '../src/projection/model.ts'

type Cut={began:number,published:number,observed:number,delta:number,target:Pin,stats:Answer['stats'][]}
const sum=(a:number[])=>a.reduce((n,x)=>n+x,0)
const p99=(a:number[])=>[...a].sort((x,y)=>x-y)[Math.ceil(.99*a.length)-1]

function bound(path:string,start:number) {
  assert(Number.isSafeInteger(start) && start>=1)
  const db=new DatabaseSync(path,{readOnly:true})
  try {
    const events=db.prepare('SELECT kind,value FROM events WHERE rowid>=? ORDER BY rowid LIMIT 256').all(start)
    assert.equal(events.length,256)
    const cuts=new Map<number,{service:number,query:number,reverse:number}>()
    const service={audit:0,barrier:0,commit:0,reverse:0,syncResidual:0,query:0}
    let owner='',first=0,last=0,reads=0,bytes=0,incomingReads=0,incomingBytes=0
    for (let i=0;i<events.length;i+=2) {
      assert.equal(events[i].kind,'projection')
      assert.equal(events[i+1].kind,'cut')
      const meter:ProjectionMeter=JSON.parse(String(events[i].value))
      const cut:Cut=JSON.parse(String(events[i+1].value))
      assert(meter.complete && cut.target.heads.length===1 && cut.stats.length===6)
      const [head]=cut.target.heads
      if (i===0) {
        owner=head.owner
        first=Number(head.seq)-cut.delta+1
        last=first-1
      }
      assert.equal(head.owner,owner)
      assert.equal(Number(head.seq),last+cut.delta)
      last=Number(head.seq)
      const {began,published,observed}=cut
      const {source:{auditMs},barrierMs,commitMs,reverseMs}=meter
      const query=observed-published
      service.audit+=auditMs
      service.barrier+=barrierMs
      service.commit+=commitMs
      service.reverse+=reverseMs
      service.syncResidual+=published-began-auditMs-barrierMs-commitMs-reverseMs
      service.query+=query
      cuts.set(observed,{service:observed-began,query,reverse:reverseMs})
      for (const [i,s] of cut.stats.entries()) {
        reads+=s.reads
        bytes+=s.bytes
        if (i===2 || i===3) {
          incomingReads+=s.reads
          incomingBytes+=s.bytes
        }
      }
    }
    assert(cuts.size===128 && last>=first && last-first<512)
    const rows=db.prepare('SELECT commitMs,queryMs FROM journal WHERE owner=? AND seq BETWEEN ? AND ? LIMIT 512')
      .all(owner,first,last)
    assert.equal(rows.length,last-first+1)
    const elapsed=sum(Object.values(service))
    const actual:number[]=[],freeReads:number[]=[],freeService:number[]=[]
    for (const {commitMs,queryMs} of rows) {
      assert(typeof commitMs==='number' && typeof queryMs==='number')
      const cut=cuts.get(queryMs)
      assert(cut)
      const latency=queryMs-commitMs
      actual.push(latency)
      freeReads.push(Math.max(0,latency-cut.query-cut.reverse))
      freeService.push(Math.max(0,latency-cut.service))
    }
    return {cuts:cuts.size,positions:rows.length,service,elapsed,reads,bytes,incomingReads,incomingBytes,
      serviceRatio:elapsed/(elapsed-service.query-service.reverse),
      p99:{actual:p99(actual),freeReads:p99(freeReads),freeService:p99(freeService)}}
  } finally { db.close() }
}

if (import.meta.main) {
  assert.equal(process.argv.length,4,'expected evidence.sqlite and first projection rowid')
  console.log(JSON.stringify(bound(process.argv[2],Number(process.argv[3]))))
}
