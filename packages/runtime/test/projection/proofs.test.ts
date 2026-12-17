import assert from 'node:assert/strict'
import test from 'node:test'
import { sha256, type Version } from 'digital-objects/durable-contract'
import { audit, commit, covered, head, latest, root, writeProof } from '../../src/projection/audit.ts'
import { Files, type Bucket } from '../../src/projection/files.ts'
import type { Manifest } from '../../src/projection/model.ts'
import { next, scope, source } from './fixtures.ts'

// Only metadata and conditional writes. No Parquet or remote services needed.
function memory() {
  const data = new Map<string,string>()
  const bucket:Bucket = {
    async get(key:string) {
      const text = data.get(key)
      if (text===undefined) return null
      const bytes = new TextEncoder().encode(text)
      return {size:bytes.byteLength,etag:sha256(text),text:async()=>text,arrayBuffer:async()=>bytes.buffer}
    },
    async put(key,bytes,{onlyIf,sha256:checksum}) {
      assert(typeof bytes==='string')
      const old = data.get(key)
      if ('etagMatches' in onlyIf ? !old || sha256(old)!==onlyIf.etagMatches : old!==undefined) return null
      if (checksum) assert.equal(checksum,sha256(bytes))
      data.set(key,bytes)
      return {size:Buffer.byteLength(bytes),etag:sha256(bytes)}
    },
  }
  return {data,files:()=>new Files(bucket)}
}

type Previous = {value:Manifest,etag:string} | null
async function append(files:Files, previous:Previous, batch:Version[]) {
  const roster = new Map(previous?.value.heads.map(h=>[h.owner,h]))
  for (const row of batch) roster.set(row.owner,head(row))
  const {heads,accepted} = await audit(files,scope,[...roster.values()],batch,previous?.value)
  const proof = await writeProof(files,accepted,previous?.value)
  const value = await commit(files,previous,{schema:1,scope,heads,proof,
    buckets:1,docs:[],rels:[],parent:previous?.value.commit ?? null})
  return {value,etag:sha256(JSON.stringify(value))}
}

test('first receipt, arbitrary delayed duplicates and historical pins stay bounded past 301 cuts',async()=>{
  const store = memory()
  const rows:Version[]=[]
  let previous:Previous = null
  for (let i=0;i<1023;i++) {
    const row = next(rows.at(-1) ?? source('a'))
    rows.push(row)
    previous = await append(store.files(),previous,[row])
    if ([300,301,511,512,1023].includes(i+1)) {
      const read = store.files()
      const {accepted} = await audit(read,scope,[row],[rows[0]],previous.value)
      assert.deepEqual(accepted,[])
      assert(read.stats.reads<=Math.ceil(Math.log2(i+2)),JSON.stringify(read.stats))
    }
  }
  const pin = previous!.value
  const repeated = store.files()
  await covered(repeated,pin,[rows[0],rows[0],rows[0]])
  assert(repeated.stats.reads<=10)
  const sparse = store.files()
  const {accepted} = await audit(sparse,scope,pin.heads,[rows[1],rows[399],rows[1002]],pin)
  assert.deepEqual(accepted,[])
  assert(sparse.stats.reads<=30)
  await assert.rejects(covered(store.files(),pin,[{...rows[1],digest:rows[0].digest}]),/conflicting historical/)
  await assert.rejects(audit(store.files(),scope,pin.heads,[next(source('a'),{id:'forged'})],pin),/conflicting/)
  const compact = await append(store.files(),previous,[])
  assert.equal(compact.value.proof,pin.proof)
  await covered(store.files(),compact.value,[rows[0]])
  const old = await latest(store.files(),scope,pin.commit)
  await covered(store.files(),old!.value,[rows[0]])
})

test('interleaved owners, route changes and generation resets select the right authenticated subtree',async()=>{
  const store = memory()
  const all = new Map<string,Version[]>()
  let previous:Previous = null
  let old:Previous = null
  for (let i=0;i<90;i++) {
    const batch:Version[]=[]
    for (const [n,name] of ['a','b','c','d'].entries()) {
      if (i%(n+1)!==0) continue
      const rows = all.get(name) ?? []
      const row = next(rows.at(-1) ?? source(name))
      batch.push(row)
      rows.push(row)
      all.set(name,rows)
      if (name==='a' && i===4) {
        const moved = next({...head(row),epoch:2,obj:'moved'})
        batch.push(moved)
        rows.push(moved)
      }
    }
    previous = await append(store.files(),previous,batch)
    if (i===60) old=previous
  }
  const manifest = previous!.value
  const read = store.files()
  await covered(read,manifest,[...all.values()].flat())
  assert(read.stats.reads<=90)
  const a = all.get('a')![1]
  await assert.rejects(covered(store.files(),manifest,[{...a,obj:'imposter'}]),/historical route/)
  await assert.rejects(covered(store.files(),manifest,[{...a,tenant:'other'}]),/position/)
  const fresh = next(source('b',scope,2))
  previous=await append(store.files(),previous,[fresh,next(fresh)])
  await covered(store.files(),previous.value,[fresh,all.get('c')![0]])
  await assert.rejects(covered(store.files(),previous.value,[all.get('b')![0]]),/position/)
  await covered(store.files(),old!.value,[a,all.get('b')![1]])
})

test('a lost head race, missing proof or tampered subtree cannot authenticate a fabricated receipt',async()=>{
  const store = memory()
  const a = next(source('a'))
  const b = next(a)
  const losing = next(a,{id:'wrong'})
  const first = await append(store.files(),null,[a])
  const winner = await append(store.files(),first,[b])
  await assert.rejects(append(store.files(),first,[losing]),/concurrent publication/)
  const final = await append(store.files(),winner,[next(b)])
  await assert.rejects(covered(store.files(),final.value,[losing]),/conflicting/)
  const page = 'audit/'+winner.value.proof+'.json'
  const text = store.data.get(page)!
  store.data.set(page,text.replace(b.digest,losing.digest))
  await assert.rejects(covered(store.files(),final.value,[losing]),/changed metadata/)
  store.data.delete(page)
  await assert.rejects(covered(store.files(),final.value,[b]),/missing receipt proof/)
  assert.deepEqual((await latest(store.files(),scope))?.value,final.value)
})

test('old arrays and compacted legacy cuts remain readable after a proof upgrade',async()=>{
  const store = memory()
  const rows:Version[]=[]
  for (let i=0;i<4;i++) {
    const row = next(rows.at(-1) ?? source('old'))
    rows.push(row)
    const intervals = JSON.stringify([{owner:row.owner,gen:row.gen,first:row.seq,digests:[row.digest]}])
    store.data.set('audit/'+sha256(intervals)+'.json',intervals)
    const previous=await latest(store.files(),scope)
    const payload={schema:1,scope,heads:[head(row)],proof:sha256(intervals),buckets:1,
      docs:[],rels:[],parent:previous?.value.commit ?? null}
    if (previous) store.data.set('commits/'+previous.value.commit+'.json',JSON.stringify(previous.value))
    store.data.set('heads/'+root(scope)+'.json',JSON.stringify({...payload,commit:sha256(JSON.stringify(payload))}))
  }
  const legacy=await latest(store.files(),scope)
  await covered(store.files(),legacy!.value,[rows[0]])
  const compact=await append(store.files(),legacy,[])
  const extra=next(rows.at(-1)!)
  const upgraded=await append(store.files(),compact,[extra,next(extra)])
  await covered(store.files(),upgraded.value,[...rows,extra])
  await assert.rejects(covered(store.files(),upgraded.value,[{...rows[1],digest:extra.digest}]),/conflicting/)
  store.data.delete('commits/'+compact.value.commit+'.json')
  await covered(store.files(),upgraded.value,[extra])
  await assert.rejects(covered(store.files(),upgraded.value,[rows[0]]),/missing parent/)
})
