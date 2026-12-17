import assert from 'node:assert/strict'
import { gunzipSync } from 'node:zlib'
import { digest } from '../shared.mjs'
import { columns, raw, rawBytes, reference, width } from './notice-worker.mjs'

export function decode(bytes) {
  const data=bytes[0]===31 && bytes[1]===139 ? gunzipSync(bytes,{maxOutputLength:80e6}) : bytes
  const rows=data.toString('utf8').trim().split('\n').flatMap(l=>JSON.parse(l))
  assert(rows.length && rows.every(r=>r && typeof r==='object'))
  return rows
}

export function scoped(rows, run) {
  return rows.length>0 && rows.every(r=>typeof r.tag==='string' && r.tag.startsWith(run+'-')
    && /^(ref|raw)-[01]$/.test(r.tag.slice(run.length+1)))
}

export function audit(arms, run) {
  const expected=new Map()
  for (const arm of arms) for(const job of arm.jobs) for(const b of job.batches) {
    const key=job.tag+'/'+b.start
    assert(!expected.has(key) && b.rows===width && job.tag===run+'-'+arm.mode+'-'+arm.wave)
    expected.set(key,{b,seen:new Set(),mode:arm.mode})
  }
  let verified=0, notices=0, rows=0
  const check=(r,want)=>assert(columns.every(k=>r[k]===want[k]),'Source mismatch')
  return {
    async accept(group,stamp,read){
      assert(scoped(group,run))
      for(const r of group){
        const ref=r.type==='segment'
        const n=ref?r.seq:Number(r.id.split(':')[1])
        const start=Math.floor(n/width)*width
        const e=expected.get(r.tag+'/'+start)
        assert(e && e.mode===(ref?'ref':'raw') && Number.isSafeInteger(n) && !e.seen.has(n),'Unexpected or duplicate record')
        const {b,seen}=e
        if(ref) {
          const key=r.tag+'-'+start+'.jsonl'
          check(r,reference(key,b.hash,b.sentMs,start))
          const body=await read(key)
          assert.equal(await digest(body),b.hash,'Object digest mismatch')
          assert(body.toString('utf8')===rawBytes(raw(start,b.sentMs)),'Object content mismatch')
          notices++
          verified+=width
        } else {
          check(r,eventRow(n,b.sentMs))
          verified++
          rows++
        }
        seen.add(n)
        b.fileLagMs=Math.max(b.fileLagMs??-Infinity,stamp-b.sentMs)
      }
    },
    result(){
      const complete=expected.size>0 && [...expected.values()].every(x=>x.seen.size===(x.mode==='ref'?1:width))
      return {complete,verified,notices,rows}
    }
  }
}
import { event as eventRow } from './k2-fixture.mjs'
