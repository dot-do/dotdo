// Throwaway prototype. Run from packages/runtime with Node 22.23 or newer.
// All objects live in memory. No R2 binding, network, or live tenant data.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { Files } from '../../src/projection/files.ts'
import { head } from '../../src/projection/audit.ts'
import { fold } from '../../src/projection/parts.ts'
import { Projection } from '../../src/projection/index.ts'
import { shard } from '../../src/projection/model.ts'
import { next, scope, source } from '../../test/projection/fixtures.ts'

const sha = input => createHash('sha256').update(input).digest('hex')
const sum = parts => parts.reduce((total, part) => total + part.size, 0)
const collection = { type:'Collection', id:'bookmarks' }
const owner = source('writer', scope)
const verb = 'linksTo'
const pageSize = 25
const leafSize = 128
const uri = i => 'https://catalog.example/items/' + String(i).padStart(8,'0') + '-' + sha('item/'+i).slice(0,12)
const list = (from, count) => Array.from({length:count},(_,i) => uri(from+i))
const payload = links => JSON.stringify({name:'Reading list',linksTo:links})
const stats = files => ({bytes:files.stats.bytes, gets:files.stats.reads})

// Minimal conditional and range operations for the actual dotdo Parquet codec.
class Memory {
  objects = new Map()
  async put(key, input, {onlyIf,sha256}) {
    const prior = this.objects.get(key)
    if ('etagMatches' in onlyIf ? prior?.etag!==onlyIf.etagMatches : prior) return null
    const bytes = typeof input==='string' ? new TextEncoder().encode(input) : new Uint8Array(input)
    const etag = sha(bytes)
    if(sha256) assert.equal(etag,sha256)
    const meta = {size:bytes.length,etag}
    this.objects.set(key,{...meta,bytes})
    return meta
  }
  async get(key,options) {
    const value = this.objects.get(key)
    if (!value) return null
    const {bytes,size,etag} = value
    if (options) assert.equal(options.onlyIf.etagMatches,etag)
    const range = options?.range
    return {size,etag,range,text:async()=>new TextDecoder().decode(bytes),
      arrayBuffer:async()=>range ? bytes.slice(range.offset,range.offset+range.length).buffer : bytes.slice().buffer}
  }
  get size() { return sum([...this.objects.values()]) }
  bytesFor(kind) {
    return sum([...this.objects].filter(([k])=>k.startsWith(kind+'/') && k.endsWith('.parquet')).map(([,v])=>v))
  }
}
const io = store => new Files(store,32<<20,4)
function doc(id,links,version) {
  const row=next(owner,{...collection,id,data:payload(links)})
  // The page is a projected chunk of one revision, not an independently sealed journal entry.
  return {...version,type:collection.type,id,deleted:0,data:row.data,content:'',h:row.h}
}
const initial = head(next(owner,collection))
const revised = head(next(initial,collection))

// Control: publish the same references as both ordinary fields and explicit deltas.
// Use the real v4 publisher and query path, including its bounds and reverse fallback.
async function native(n) {
  const store = new Memory(), app = new Projection(store)
  const links = list(0,n)
  const row=next(owner,{...collection,data:payload(links),rels:links.map(ref=>({verb,ref,deleted:0}))})
  const result={n}
  try {
    await app.publish(scope,[row],[row])
  } catch (error) {
    if (!/budget exceeded/.test(error.message)) throw error
    return {...result, failure:error.message}
  }
  Object.assign(result,{docs:store.bytesFor('docs'),out:store.bytesFor('rels'),in:store.bytesFor('reverse')})
  const outgoing=await app.query([scope],{kind:'outgoing',id:collection.id,verb})
  assert.deepEqual(outgoing.rows.map(row=>row.ref),links)
  result.allOutgoingBytes=outgoing.stats.bytes
  const last = links.at(-1)
  links[n-1]=uri(n)
  const edit=next(row,{...collection,data:payload(links),rels:[
    {verb,ref:last,deleted:1},{verb,ref:uri(n),deleted:0}
  ]})
  await app.publish(scope,[edit],[edit],{reverse:false})
  for(const [target,count] of [[last,0],[uri(n),1]]) {
    assert.equal((await app.query([scope],{kind:'incoming',target,verb})).rows.length,count)
  }
  return result
}

// Forward storage. One ordinary document, or an ordered list of bounded document pages.
// Two levels of immutable metadata are enough for the measured range. A deeper tree
// would be needed for arbitrarily large collections. No separate forward edge table.
async function shape(n, width) {
  const store = new Memory()
  const write = io(store)
  const make = (page,links,version) => write.put('docs',page,[
    doc(width ? collection.id+'/'+page : collection.id,links,version)
  ])
  const save = async value => {
    const data=JSON.stringify(value), key=sha(data)
    await write.immutable('map/'+key,data,key)
    return key
  }
  const readMap = async (files,key) => (await files.metadata('map/'+key,key)).value
  const load = async (files,part) => JSON.parse((await files.read(part))[0].data).linksTo
  const step=width || n
  const leaves=[], parts=[]
  let page=0
  try {
    for(let start=0;start<n;start+=step) {
      const part=await make(page++,list(start,Math.min(n-start,step)),initial)
      parts.push(part)
      if (width && (parts.length===leafSize || start+step>=n)) leaves.push(await save(parts.splice(0)))
    }
  } catch(error) {
    if(width || !/partition byte budget/.test(error.message)) throw error
    return {n,width, failure:error.message}
  }
  const root = await save({...collection,scope,n,width,...(width?{leaves}:{inline:parts[0]})})
  const initialBytes=store.size
  async function open(files,pin,index) {
    const top = await readMap(files,pin)
    const p=Math.floor(index/(top.width||top.n)), l=Math.floor(p/leafSize)
    const leaf=top.inline?[top.inline]:await readMap(files,top.leaves[l])
    return {top,p,l,leaf,links:await load(files,leaf[p%leafSize])}
  }
  // The cursor is trusted in this in-process experiment. Check scope before reading any bytes.
  async function sliceAt(pin,offset,limit) {
    const files=io(store), values=[]
    const top=await readMap(files,pin)
    while(values.length<limit && offset<top.n) {
      const page=Math.floor(offset/step)
      const part=top.inline ?? (await readMap(files,top.leaves[Math.floor(page/leafSize)]))[page%leafSize]
      const links=await load(files,part)
      const start=offset%step
      const chunk=links.slice(start,start+limit-values.length)
      assert(chunk.length)
      values.push(...chunk)
      offset+=chunk.length
    }
    return {values,io:stats(files)}
  }
  const first=await sliceAt(root,0,pageSize)
  assert.deepEqual(first.values,list(0,Math.min(n,pageSize)))
  // Edit a full page independently, to avoid measuring just a short final page.
  const sample=await open(io(store),root,3)
  sample.links[3]=uri(n+2)
  const fullBefore=store.size
  const replacement=await make(0,sample.links,revised)
  if (width) {
    sample.leaf[0]=replacement
    sample.top.leaves[0]=await save(sample.leaf)
  } else sample.top.inline=replacement
  const editedFirst=await save(sample.top)
  const fullPageEditBytes=store.size-fullBefore
  assert.equal((await sliceAt(editedFirst,0,pageSize)).values[3],uri(n+2))
  assert.equal((await sliceAt(root,0,pageSize)).values[3],uri(3))
  const editRead=io(store)
  const {top,p,l,leaf,links}=await open(editRead,root,n-1)
  const old=links.at(-1), ref=uri(n)
  assert.equal(old,uri(n-1))
  links[links.length-1]=ref
  const beforeEdit=store.size
  leaf[p%leafSize]=await make(p,links,revised)
  if(width) top.leaves[l]=await save(leaf)
  else top.inline=leaf[0]
  const updated=await save(top)
  const writeBytes=store.size-beforeEdit
  assert.equal((await sliceAt(updated,n-1,1)).values[0],ref)
  assert.equal((await sliceAt(root,n-1,1)).values[0],old)
  if(width && n>step) {
    const start=step-8
    assert.deepEqual((await sliceAt(root,start,pageSize)).values,list(start,Math.min(pageSize,n-start)))
  }
  // An append updates only the tail and the two map nodes. A full tail creates a new page.
  const beforeAppend=store.size
  const pageNo=Math.floor(n/step)
  if(width) {
    const leafNo=Math.floor(pageNo/leafSize)
    const tail=pageNo===p ? [...links,uri(n+1)] : [uri(n+1)]
    const tailParts=leafNo===l ? leaf : []
    tailParts[pageNo%leafSize]=await make(pageNo,tail,head(next(revised,collection)))
    top.leaves[leafNo]=await save(tailParts)
  } else {
    top.inline=await make(0,[...links,uri(n+1)],head(next(revised,collection)))
  }
  top.n++
  const extended=await save(top)
  const last=await open(io(store),extended,n)
  assert.equal(last.links.at(-1),uri(n+1))
  assert.equal(last.top.n,n+1)
  assert.deepEqual((await sliceAt(extended,n-2,3)).values,[uri(n-2),uri(n),uri(n+1)])
  const result={n,width,pages:page,initialBytes,first:first.io,fullPageEditBytes,
    editRead:stats(editRead),writeBytes,appendBytes:store.size-beforeAppend}
  if(width===256) {
    const oldPage=await open(io(store),root,n-1)
    const newPage=await open(io(store),updated,n-1)
    // A set of distinct targets. This fixture has one link per target.
    const oldRefs=new Set(oldPage.links), newRefs=new Set(newPage.links)
    const removals=[...oldRefs].filter(r=>!newRefs.has(r))
    const additions=[...newRefs].filter(r=>!oldRefs.has(r))
    assert.deepEqual(removals,[old])
    assert.deepEqual(additions,[ref])
    const original=await readMap(io(store),root)
    async function* documents() {
      for (const leaf of original.leaves) {
        for(const part of await readMap(io(store),leaf)) yield await load(io(store),part)
      }
    }
    output.incoming.push(await indexCheck(n,documents(),removals[0],additions[0]))
  }
  return result
}

// Rebuild the only relationship index from the pinned page documents. Sort by target
// within a hash of the full URL. Using the host alone would put this entire fixture
// in one bucket. This intentionally tests exact lookups, not host-wide scans.
async function indexCheck(n,documents,previous,replacement) {
  const store = new Memory()
  const buckets=2**Math.ceil(Math.log2(Math.max(1,n/8192)))
  const pending=Array.from({length:buckets},()=>[])
  let recordCount=0
  for await (const links of documents) {
    for(const ref of links){
      pending[shard(ref,buckets)].push(ref)
      recordCount++
    }
  }
  assert.equal(recordCount,n)
  const edge=(ref,deleted=0,pos=initial)=>({...pos,...collection,verb,ref,deleted})
  const write=io(store)
  const base=[]
  let largestBucket=0
  for(const [i,group] of pending.entries()){
    largestBucket=Math.max(largestBucket,group.length)
    const rows=group.sort().map(ref=>edge(ref))
    base[i]=[await write.put('reverse',i,rows)]
    group.length=0
  }
  const bytes=store.bytesFor('reverse')
  assert.equal(store.bytesFor('rels'),0)
  const beforePositions=structuredClone(base)
  const lookup=async (parts,ref) => {
    const f=io(store)
    const rows=await fold(f,scope,parts[shard(ref,buckets)],{ref:{$eq:ref}})
    return [...rows.values()].filter(r=>r.ref===ref && !r.deleted).map(r=>r.id)
  }
  const check=async(parts,after)=>{
    assert.deepEqual(await lookup(parts,previous),after?[]:[collection.id])
    assert.deepEqual(await lookup(parts,replacement),after?[collection.id]:[])
    assert.deepEqual(await lookup(parts,uri(0)),[collection.id])
  }
  await check(base,false)
  const delta=new Map()
  for(const r of [edge(previous,1,revised),edge(replacement,0,revised)]) {
    const bucket=shard(r.ref,buckets)
    if(!delta.has(bucket))delta.set(bucket,[])
    delta.get(bucket).push(r)
  }
  for(const [i,changes] of delta) base[i].push(await write.put('reverse',i,changes))
  const changeBytes=store.bytesFor('reverse')-bytes
  await check(base,true)
  // Keep the earlier files for a pinned reader. Replay the same delta idempotently.
  for(const i of delta.keys()) {
    const merged=await fold(io(store),scope,[...base[i],base[i][1]])
    const rows=[...merged.values()].sort((a,b)=>a.ref<b.ref?-1:a.ref>b.ref?1:0)
    base[i]=[await write.put('reverse',i,rows)]
  }
  await check(base,true)
  await check(beforePositions,false)
  return {n,buckets,largestBucket,bytes,changeBytes,changedBuckets:delta.size,
    compactedBytes:[...delta.keys()].reduce((s,i)=>s+base[i][0].size,0)}
}

// Optional forward rows. Test only the boundary of one field on one collection.
// The driver keeps an oracle array to validate the pins. Readers use only saved objects.
const rawLimit=65536
async function cutoff(limit, long=false, layout='out-v1', chunk=256) {
  const target=i=>uri(i)+(long?'?q='+Array.from({length:8},(_,j)=>sha(i+'/'+j)).join(''):'')
  const all=Array.from({length:limit+2},(_,i)=>target(i))
  const size=refs=>Buffer.byteLength(JSON.stringify(refs))
  const inline=refs=>refs.length<=limit && size(refs)<=rawLimit
  let boundary=limit
  while(!inline(all.slice(0,boundary))) boundary--
  const store=new Memory(), write=io(store)
  async function save(refs,prior=null,compact=false,forceInline=false) {
    const start=store.size
    // Stay external after a withdrawal until an explicit low-water compaction.
    const small=refs.length<=limit/2 && size(refs)<=rawLimit/2
    const external=!forceInline && (!inline(refs) || (prior?.external===true && !(compact && small)))
    const meta=external?{layout,count:refs.length,width:chunk}:refs
    const row=next(prior?.version ?? owner,{...collection,data:payload(meta)})
    const version=head(row)
    const pages=[]
    if (external) for(let offset=0;offset<refs.length;offset+=chunk) {
      const page=offset/chunk, links=refs.slice(offset,offset+chunk)
      const existing=prior?.pages[page]
      // Pass the changed page number directly in a real writer. The oracle can compare here.
      if(existing && links.length===Math.min(chunk,prior.oracle.length-offset)
         && links.every((url,i)=>url===prior.oracle[offset+i])) {
        pages.push(existing)
      } else if(layout==='doc-v1') {
        pages.push(await write.put('docs',page,[doc(collection.id+'/'+page,links,version)]))
      } else {
        const edges=links.map(ref=>({...version,...collection,verb,ref,deleted:0}))
        pages.push(await write.put('rels',page,edges))
      }
    }
    const data=await write.put('docs',0,[{...version,...collection,deleted:0,data:row.data,content:'',h:row.h}])
    const text=JSON.stringify({scope,data,pages}),pin=sha(text)
    await write.immutable('pins/'+pin,text,pin)
    return {pin,pages,external,oracle:refs,written:store.size-start,version}
  }
  async function read(pin,offset,limit=25){
    const files=io(store)
    const snapshot=(await files.metadata('pins/'+pin,pin)).value
    assert.deepEqual(snapshot.scope,scope)
    const record=(await files.read(snapshot.data))[0]
    const value=JSON.parse(record.data).linksTo
    let result=[]
    if(Array.isArray(value)) result=value.slice(offset,offset+limit)
    else {
      assert(['doc-v1','out-v1'].includes(value.layout) && snapshot.pages.length===Math.ceil(value.count/value.width))
      while(offset<value.count && result.length<limit) {
        const part=snapshot.pages[Math.floor(offset/value.width)]
        const rows=await files.read(part)
        const refs=value.layout==='doc-v1'?JSON.parse(rows[0].data).linksTo:rows.map(r=>r.ref)
        const start=offset%value.width
        const slice=refs.slice(start,start+limit-result.length)
        assert(slice.length)
        result.push(...slice)
        offset+=slice.length
      }
    }
    return {result,...stats(files)}
  }
  const check=async (revision,offset=0)=>{
    const {result,...rest}=await read(revision.pin,offset)
    assert.deepEqual(result,revision.oracle.slice(offset,offset+25))
    return rest
  }
  const at=await save(all.slice(0,boundary))
  const plus=await save(all.slice(0,boundary+1),at)
  const more=await save(all.slice(0,boundary+2),plus)
  const back=await save(all.slice(0,boundary),more)
  const compacted=await save(all.slice(0,Math.floor(boundary/2)),back,true)
  assert.deepEqual([at,plus,more,back,compacted].map(r=>r.external),[false,true,true,true,false])
  for(const snapshot of [at,plus,more,back,compacted]) {
    await check(snapshot)
    await check(snapshot,Math.max(0,snapshot.oracle.length-10))
    if(snapshot.oracle.length>chunk)await check(snapshot,chunk-8)
  }
  // A missing part is not an empty relationship set. An older pin remains available.
  const key=plus.pages[0].name,bytes=store.objects.get(key)
  store.objects.delete(key)
  await assert.rejects(check(plus),/unavailable/)
  await check(at)
  store.objects.set(key,bytes)
  await check(plus)
  const edit=plus.oracle.slice()
  edit[3]=target(limit+20)
  const changed=await save(edit,plus)
  await check(changed)
  await check(plus)
  const kept=await save(plus.oracle,at,false,true)
  const keptEdit=await save(edit,kept,false,true)
  await check(keptEdit)
  const keptRead=await check(kept)
  return {limit,long,layout,chunk,boundary,inlineBytes:size(at.oracle),nextBytes:size(plus.oracle),
    before:await check(at),after:await check(plus),keptRead,keptWrite:kept.written,keptEdit:keptEdit.written,
    crossingWrite:plus.written,nextAppend:more.written,editFourth:changed.written,parts:plus.pages.length}
}

const output={fixture:'urls-v1',node:process.version,control:[],documents:[],incoming:[]}
output.cutoffs=[]
for(const limit of [100,500,1000])for(const long of [false,true]) {
  for(const layout of ['doc-v1','out-v1'])for(const width of long?[256,56]:[256]) {
    const result=await cutoff(limit,long,layout,width)
    console.error('threshold',JSON.stringify(result))
    output.cutoffs.push(result)
  }
}
if (process.argv.includes('--cutoff')) {
  console.log(JSON.stringify(output.cutoffs,null,2))
  process.exit(0)
}
for(const n of [8,1000,32769]) {
  const item=await native(n)
  output.control.push(item)
  console.error('control',JSON.stringify(item))
}
const sizes=process.argv.includes('--quick')?[8,256,1000,100000]:[8,256,1000,100000,1000000]
for(const n of sizes){
  for(const width of n===100000?[0,64,256,1024]:[0,256]){
    const item=await shape(n,width)
    output.documents.push(item)
    console.error('docs',JSON.stringify(item))
  }
  console.error('inbound',JSON.stringify(output.incoming.at(-1)))
}
console.log(JSON.stringify(output,null,2))
