import assert from 'node:assert/strict'
import { digest, headKey } from '../shared.mjs'
import { normalizePolicy } from '../policy.mjs'
import { encode, putSegment } from '../projector.mjs'
import { backlinks, syncReverse } from '../reverse.mjs'
import { matchTarget } from '../targets.mjs'
import { annotate, filteredBacklinks } from './prune.mjs'

const target = 'schema.org.ai/Dataset'
const verb = 'type'
const dense = 'https://schema.org.ai/Person'
const size = x => Buffer.byteLength(JSON.stringify(x))
const normalize = rows => rows.map(r => [r.ns,r.branch,r.id,r.dir,r.verb,r.ref,r.type,r.gen,r.seq,r.deleted]).sort()
const policy = normalizePolicy({defaults:{reverseEdges:'global'},reverse:{buckets:1}})

// Real Snappy Parquet. Simulate a whole-file read for *both* paths on the
// first physical range to each small file, including uncovered outgoing files.
function store() {
  const objects = new Map()
  const files = {
    async put(name, value) {
      const entry = { value, size: value.byteLength ?? Buffer.byteLength(value), etag: await digest(value) }
      objects.set(name, entry)
      return entry
    },
    async get(name, opts) {
      const entry = objects.get(name)
      if (!entry) return null
      const {value, size, etag} = entry
      if (!opts) return {size, etag, json:async () => JSON.parse(value)}
      assert.equal(opts.onlyIf.etagMatches, etag)
      const {offset, length} = opts.range
      const body = value.slice(offset, offset + length)
      return {size, etag, range:opts.range, arrayBuffer:async () => body}
    },
  }
  return { files, objects, query() {
    const cache = new Map()
    const stats = { heads:0, headBytes:0, ranges:0, dataBytes:0 }
    return {stats, async get(name, opts) {
      if (!opts) {
        const head = await files.get(name)
        stats.heads++
        stats.headBytes += head?.size ?? 0
        return head
      }
      const entry = objects.get(name)
      if (!entry) return null
      assert(entry.size <= 256 * 1024)
      assert.equal(opts.onlyIf.etagMatches, entry.etag)
      if (!cache.has(name)) {
        const item = await files.get(name,{...opts,range:{offset:0,length:entry.size}})
        cache.set(name, await item.arrayBuffer())
        stats.ranges++
        stats.dataBytes += entry.size
      }
      const {offset,length} = opts.range
      const body = cache.get(name).slice(offset, offset+length)
      return {size:entry.size, etag:entry.etag, range:opts.range, arrayBuffer:async () => body}
    }}
  }}
}

export async function fixture(count=96) {
  const {files, objects, query} = store()
  const pins = [], events = [], sources = []
  const put = rows => putSegment(files, encode(rows), rows.length)
  for (let s=0; s<count; ++s) {
    const ns = 'owner-' + String(s).padStart(3,'0') + '.example'
    sources.push(ns)
    const branch = 'main'
    const row = (i, ref, seq=i+1, deleted=0, kind=verb) => ({ns, branch, id:'item-'+String(i).padStart(4,'0'),
      dir:'out',verb:kind,ref,type:'Thing',gen:1,seq,deleted})
    const initial = [row(0,'https://SCHEMA.ORG.AI/Dataset'),row(1,dense)]
    const pin = { ns, branch, reverseEdges:'global', rels:{0:await put(initial)} }
    await files.put(await headKey(ns,branch),JSON.stringify(pin))
    const pending = [row(2,'https://schema.org.ai/A'), row(3,dense),
      row(4,'https://schema.org.ai/Z'), row(5,target,6,0,'uses')]
    for (let i=6; i<18; ++i) pending.push(row(i,'https://schema.org.ai/B/'+s+'/'+i))
    if (s===0) pending.unshift(row(0,'https://SCHEMA.ORG.AI/Dataset',19,1))
    if (s===1) pending.push(row(18,target,19))
    if (s===2) pending.push(row(18,target+'/Sibling',19))
    events.push(...initial,...pending)
    pin.rels[0].deltas = [await annotate(await put(pending),pending)]
    pins.push(pin)
  }
  await syncReverse(files,policy,{scopes:pins,coalesce:true})
  const plain = JSON.parse(JSON.stringify(pins,(k,v)=>k==='hint'?undefined:v))
  const oracle = q => {
    const winners = new Map()
    for(const r of events) if(q.sources.includes(r.ns)) winners.set(JSON.stringify([r.ns,r.branch,r.id,r.verb,r.ref]),r)
    const match = matchTarget(q.target, q.match)
    return normalize([...winners.values()].filter(r=>!r.deleted && (!q.verb||r.verb===q.verb) && match.test(r.ref))
      .map(r=>({...r,dir:'in',ref:r.id,id:r.ref})))
  }
  return {query,plain,pins,sources,oracle,objects}
}

export async function measure() {
  const {query,plain,pins,sources,oracle}=await fixture()
  const cases=[]
  for(const [scenario,t,v,match] of [
    ['sparse',target,verb,'exact'], ['missing','schema.org.ai/Other',verb,'exact'],
    ['dense',dense,verb,'exact'], ['baseFallback',target,verb,'base']
  ]) {
    const q={target:t,verb:v,match,sources,coalesce:true,maxCoalescedBytes:256*1024}
    const expected=oracle(q)
    const run=async (reader,heads)=>{
      const files=query()
      const {rows}=await reader(files,q,heads)
      assert.deepEqual(normalize(rows),expected)
      const {heads:rootGets,headBytes,ranges,dataBytes}=files.stats
      const pinBytes=heads.reduce((sum,p)=>sum+size(p),0)
      return {ranges,dataBytes,pinnedGets:ranges+rootGets,pinnedBytes:dataBytes+headBytes,
        coldGets:ranges+rootGets+heads.length,coldBytes:dataBytes+headBytes+pinBytes,pinBytes}
    }
    const control=await run(backlinks,plain),filtered=await run(filteredBacklinks,pins)
    const ratios=Object.fromEntries(Object.keys(control).map(k=>[k,+(control[k]/filtered[k]).toFixed(3)]))
    cases.push({scenario,rows:expected.length,control,filtered,ratios})
  }
  const sparse=cases[0]
  assert(sparse.ratios.ranges>=10 && sparse.ratios.pinnedGets>=10)
  return {runtime:'Local Node with in-memory objects, whole-file coalescing through 256 KiB per file on both paths',
    scopes:sources.length,verified:'All columns checked against ordered outgoing mutations after tombstones and authorization',cases}
}
if(import.meta.main)console.log(JSON.stringify(await measure(),null,2))
