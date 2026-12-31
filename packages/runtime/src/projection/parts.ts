import { canonical, scopeKey, sha256, validateHead, verifyVersion, type Head, type Scope, type Version } from 'digital-objects/durable-contract'
import type { ParquetQueryFilter } from 'hyparquet'
import { head, identity, root } from './audit.ts'
import { Files, type Bucket } from './files.ts'
import type { PartitionJob, PartitionProduct, ProjectorPool, ProjectionMeter, Query } from './model.ts'
import { check, compare, join, docKey, edgeKey, shard, utf8Length, type Doc, type Edge, type Manifest, type Part, type Reverse } from './model.ts'
import { urlTarget } from './targets.ts'

const keyOf = (row:Doc|Edge) => 'verb' in row ? edgeKey(row) : docKey(row)
const host = (ref:string) => urlTarget(ref)?.host ?? ref
export const maxDeltas = 4

// Compact, versioned Bloom filters live inside the authenticated manifests.
// Hash collisions only add work. Predicates still run on actual winning rows.
function mask(...value:unknown[]) {
  const n = shard(JSON.stringify(value),2**32)
  return (1n<<BigInt(n&127)) | (1n<<BigInt((n>>>8)&127)) | (1n<<BigInt((n>>>16)&127))
}

function reference(ref:string, exact:boolean) {
  const url = urlTarget(ref)
  return mask(exact?'ref':'host',(exact ? url?.href : url?.host) ?? ref)
}

function hint(p:Part) {
  return p.bloom1 && /^[a-f0-9]{1,32}$/.test(p.bloom1) ? BigInt('0x'+p.bloom1) : undefined
}

// Derive summaries at the coordinator from authenticated owner rows.
// A compaction ORs the previous summaries.
// Extra bits from overwritten values and removed generations are harmless.
export function summarize(parts:Pick<Manifest,'docs'|'rels'>, old:Manifest|undefined, buckets:number, rows:Version[]) {
  const byShard = groups(rows,r=>shard(r.id,buckets))
  for (const kind of ['docs','rels'] as const) {
    const prior = groups(old?.[kind]??[],p=>p.shard)
    for (const [stripe,run] of groups(parts[kind],p=>p.shard)) {
      const last = run.at(-1)!
      const before = prior.get(stripe)??[]
      if (before.some(p=>p.name===last.name)) continue
      const changes = byShard.get(stripe)??[]
      const prefix = run.length===1 ? before.map(hint) : []
      if (changes.length>32 || prefix.includes(undefined)) continue
      let bits = prefix.reduce<bigint>((a,b)=>a|b!,0n)
      for (const row of changes) {
        bits |= mask('type',row.type) | mask('id',row.id)
        if (kind==='docs') {
          const data = row.data ? JSON.parse(row.data) : {}
          for (const [key,value] of Object.entries(data)) {
            if (value===null || typeof value!=='object') bits |= mask('field',key,value)
          }
        } else {
          for (const {ref,verb} of row.rels) bits |= mask('verb',verb) | reference(ref,true) | reference(ref,false)
        }
      }
      last.bloom1 = bits.toString(16)
    }
  }
}

export function prune(parts:Part[], query:Query) {
  let keys = query.type ? mask('type',query.type) : 0n
  if ('id' in query && query.id) keys |= mask('id',query.id)
  if ('verb' in query && query.verb) keys |= mask('verb',query.verb)
  if (query.kind==='incoming' && query.target) keys |= reference(query.target,!query.match || query.match==='exact')
  let fields = 0n
  if (query.kind==='where') {
    for (const [key,value] of Object.entries(query.where)) fields |= mask('field',key,value)
  }
  if (!keys && !fields) return parts
  const scan = new Set<number>()
  return parts.filter(p=>{
    const bits = hint(p)
    if (bits!==undefined && (bits&keys)!==keys) return false
    // An update can stop matching a mutable field. Once a match is
    // possible, retain every later delta in this shard, even tombstones.
    if (!fields || scan.has(p.shard)) return true
    if (bits!==undefined && (bits&fields)!==fields) return false
    scan.add(p.shard)
    return true
  })
}

export async function fold<T extends Doc|Edge>(files:Files, scope:Scope, parts:Part[], filter?:ParquetQueryFilter) {
  const winners = new Map<string,T>()
  const accept = (rows:T[]) => {
    for (const row of rows) {
      check(scopeKey(row) === scopeKey(scope), 'unavailable: wrong fragment scope')
      winners.set(keyOf(row),row)
      check(winners.size <= 32768,'unavailable: row budget exceeded')
    }
  }
  for (let i=0;i<parts.length;) {
    const start=i
    let rows=0, bytes=0
    do {
      rows+=parts[i].rows
      bytes+=parts[i++].size
    } while (i<parts.length && i-start<files.parallelReads &&
      rows+parts[i].rows<=32768 && bytes+parts[i].size<=(4<<20))
    if (i===start+1) accept(await files.read<T>(parts[start],filter))
    else {
      // Do not let a slow stale base overwrite a newer tombstone. Drain
      // outstanding requests on error, then fold strictly in manifest order.
      const wave = await Promise.allSettled(parts.slice(start,i).map(p=>files.read<T>(p,filter)))
      for (const result of wave) {
        if (result.status==='rejected') throw result.reason
        accept(result.value)
      }
    }
  }
  return winners
}

function groups<T>(values:T[], group:(v:T) => number) {
  const result = new Map<number,T[]>()
  for (const value of values) {
    const key = group(value)
    let list = result.get(key)
    if (!list) result.set(key,list = [])
    list.push(value)
  }
  return result
}

async function append<T extends Doc|Edge>(files:Files, scope:Scope, kind:'docs'|'rels'|'reverse',
  partition:number, parts:Part[], delta:Map<string,T>, compact:boolean, reset?:Set<string>, base?:Map<string,T>) {
  if (!delta.size && !compact) return parts
  let winners = delta
  if (parts.length && (compact || parts.length > maxDeltas)) {
    winners = base ?? await fold<T>(files,scope,parts)
    if (reset?.size) for (const [key,row] of winners) if (reset.has(row.owner)) winners.delete(key)
    for (const [key,row] of delta) winners.set(key,row)
    parts = []
  }
  if (!winners.size) return []
  const order = (r:T) => kind === 'reverse' && 'verb' in r ? [host(r.ref),r.ref,r.verb,r.type,r.id] :
    'verb' in r ? [r.id,r.type,r.verb,r.ref] : [r.id,r.type]
  const rows = [...winners.values()].sort((a,b) => {
    const left = order(a), right = order(b)
    for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return compare(left[i],right[i])
    return 0
  })
  return [...parts,await files.put(kind,partition,rows)]
}

// Apply in audited per-source sequence. Explicit removals are retained for
// old pins and uncovered reverse tails. Never infer deletions from absence.
export async function project(files:Files, scope:Scope, buckets:number, prior:Pick<Manifest,'docs'|'rels'>|undefined,
  accepted:Version[], reset:Set<string>, compact:boolean, only?:number[]) {
  const docs:Part[] = [], rels:Part[] = []
  const work = groups(accepted,row => shard(row.id,buckets))
  const rewrite = compact || reset.size > 0
  for (const i of only ?? Array.from({length:buckets},(_,i)=>i)) {
    const batch = work.get(i) ?? []
    const oldDocs = prior?.docs.filter(part => part.shard === i) ?? []
    const oldEdges = prior?.rels.filter(part => part.shard === i) ?? []
    if (!rewrite && !batch.length) {
      docs.push(...oldDocs)
      rels.push(...oldEdges)
      continue
    }
    const writers = new Map<string,string>()
    const deletes = new Set(batch.filter(row => row.deleted).map(docKey))
    // Keep two decoded bases live only for small rewrites. Wide or large
    // shards retain serial fold/append ordering and the usual read budget.
    const priorParts=[...oldDocs,...oldEdges]
    const overlap=files.parallelReads>1 && batch.length<=1024 &&
      priorParts.reduce((n,p)=>n+p.rows,0)<=8192 && priorParts.reduce((n,p)=>n+p.size,0)<=2<<20 &&
      batch.reduce((n,row)=>n+row.rels.length,0)<=4096 && bytesOf(JSON.stringify(batch))<=2<<20
    const reuseDocs=overlap && (rewrite || (batch.length>0 && oldDocs.length>maxDeltas))
    const reuseEdges=overlap && (rewrite || (oldEdges.length>maxDeltas && batch.some(row=>row.rels.length)))
    const readDocs=()=>{
      if ((!batch.length && !reuseDocs) || !oldDocs.length) return
      const ids = [...new Set(batch.map(row => row.id))]
      // A filtered read is never a safe compaction base.
      const filter = !reuseDocs && ids.length <= 64 ? {id:{$in:ids}} : undefined
      return fold<Doc>(files,scope,oldDocs,filter)
    }
    const readEdges=()=>deletes.size || reuseEdges ? fold<Edge>(files,scope,oldEdges) : undefined
    const [baseDocs,baseEdges]=overlap ? await join([readDocs(),readEdges()]) : [await readDocs(),await readEdges()]
    // Changes in one shard cannot hide ownership violations in older runs.
    if (baseDocs && batch.length) for (const [key,doc] of baseDocs) writers.set(key,doc.owner)
    const live = new Map<string,Set<string>>()
    if (deletes.size && baseEdges) {
      for (const [key,edge] of baseEdges) {
        if (edge.deleted || reset.has(edge.owner) || !deletes.has(docKey(edge))) continue
        const links = live.get(docKey(edge)) ?? new Set<string>()
        links.add(key)
        live.set(docKey(edge),links)
      }
    }
    const changedDocs = new Map<string,Doc>(), changedEdges = new Map<string,Edge>()
    for (const row of batch) {
      const key = docKey(row)
      check(!writers.has(key) || writers.get(key) === row.owner, 'conflicting record owner')
      writers.set(key,row.owner)
      const {type,id,deleted,data,content,h} = row
      const position = head(row)
      changedDocs.set(key,{...position,type,id,deleted,data,content,h})
      for (const delta of row.rels) {
        const edge = {...position,type,id,verb:delta.verb,ref:delta.ref,deleted:delta.deleted}
        const link = edgeKey(edge)
        changedEdges.set(link,edge)
        if (deletes.has(key)) {
          const links = live.get(key) ?? new Set<string>()
          if (delta.deleted) links.delete(link)
          else links.add(link)
          live.set(key,links)
        }
      }
      check(!deleted || !live.get(key)?.size,'delete left live edges')
    }
    const writeDocs=()=>append(files,scope,'docs',i,oldDocs,changedDocs,rewrite,reset,reuseDocs?baseDocs:undefined)
    const writeEdges=()=>append(files,scope,'rels',i,oldEdges,changedEdges,rewrite,reset,reuseEdges?baseEdges:undefined)
    const [docParts,edgeParts]=overlap ? await join([writeDocs(),writeEdges()]) : [await writeDocs(),await writeEdges()]
    docs.push(...docParts)
    rels.push(...edgeParts)
  }
  return {docs,rels}
}

const reverseKey = (scope:Scope) => 'reverse/heads/'+root(scope)+'.json'

export function reverseState(files:Files,scope:Scope) {
  return files.metadata<Reverse>(reverseKey(scope))
}

type ReverseState = Awaited<ReturnType<typeof reverseState>>

// An exact prefix per shard is a proof that only the suffix needs reconciling.
// If any covered file was folded away (or a pin predates the reverse root),
// ignore that root entirely. Never overlay an incompatible old generation.
export async function reverseTail(files:Files, pin:Pick<Manifest,'scope'|'rels'>, prior?:ReverseState) {
  const reverse = prior===undefined ? await reverseState(files,pin.scope) : prior
  const index = reverse?.value
  if (!index) return {pending:pin.rels}
  const {digest,...payload} = index
  check(sha256(JSON.stringify(payload)) === digest &&
    index.schema === 1 && scopeKey(index.scope) === scopeKey(pin.scope), 'unavailable: wrong reverse scope')
  const covered = new Set(index.coverage)
  const found:string[] = []
  const seen = new Set<number>()
  const pending:Part[] = []
  for (const part of pin.rels) {
    if (covered.has(part.name) && !seen.has(part.shard)) found.push(part.name)
    else {
      seen.add(part.shard)
      pending.push(part)
    }
  }
  if (found.length !== covered.size || !found.every((name,i) => name === index.coverage[i])) {
    return {etag:reverse.etag,pending:pin.rels}
  }
  return {etag:reverse.etag,index,pending}
}

export async function prepareReverse(files:Files, pin:Pick<Manifest,'scope'|'rels'>, buckets:number, compact:boolean,
  snapshot?:ReverseState) {
  const {scope} = pin
  const {etag,index,pending} = await reverseTail(files,pin,snapshot)
  const rebuild = compact || !index || index.buckets !== buckets
  if (!rebuild && !pending.length) return
  const updates = await fold<Edge>(files,scope,rebuild ? pin.rels : pending)
  const work = groups([...updates.values()],edge => shard(host(edge.ref),buckets))
  const parts:Part[] = []
  const byShard = groups(rebuild ? [] : index.parts,part=>part.shard)
  const write=(i:number)=>{
    const prior = byShard.get(i)??[]
    const delta = new Map((work.get(i) ?? []).map(edge => [edgeKey(edge),edge]))
    return append(files,scope,'reverse',i,prior,delta,false)
  }
  // Overlap small independent uploads only. A single large fold already
  // uses the whole read width, so always run reverse compactions alone.
  const parallel = files.parallelReads>1 && updates.size<=4096 &&
    [...byShard.values()].every(run=>run.length<=maxDeltas) &&
    [...updates.values()].reduce((n,row)=>n+row.ref.length+row.id.length+row.verb.length,0)<=(1<<18)
  for (let i=0;i<buckets;) {
    if (!parallel) parts.push(...await write(i++))
    else {
      const n=Math.min(files.parallelReads,buckets-i)
      const wave=await join(Array.from({length:n},(_,j)=>write(i+j)))
      for (const run of wave) parts.push(...run)
      i+=n
    }
  }
  const payload = {schema:1 as const,scope,buckets,coverage:pin.rels.map(p => p.name),parts}
  const next:Reverse = {...payload,digest:sha256(JSON.stringify(payload))}
  return ()=>files.cas(reverseKey(scope),next,etag)
}

export async function indexReverse(files:Files, pin:Manifest, buckets:number, compact:boolean) {
  const switchHead=await prepareReverse(files,pin,buckets,compact)
  await switchHead?.()
}

const bytesOf = utf8Length

// Count attempted writes, including immutable collisions and losing CAS
// attempts. These counters are separate from owner SQL and send accounting.
export class PublicationFiles extends Files {
  #attempts = 0
  #bytes = 0
  override async immutable(name:string, data:ArrayBuffer|string, digest:string) {
    this.#attempts++
    this.#bytes += typeof data === 'string' ? bytesOf(data) : data.byteLength
    return super.immutable(name,data,digest)
  }
  override async cas(name:string, data:object|string, prior?:string) {
    const json = typeof data === 'string' ? data : JSON.stringify(data)
    this.#attempts++
    this.#bytes += bytesOf(json)
    return super.cas(name,json,prior)
  }
  io() {
    return {reads:this.stats.reads,bytes:this.stats.bytes,putAttempts:this.#attempts,putBytes:this.#bytes}
  }
}

const assigned = ({lane,buckets,count}:Pick<PartitionJob,'lane'|'buckets'|'count'>) =>
  Array.from({length:buckets/count},(_,i)=>lane+i*count)
const hash = (value:unknown) => sha256(canonical(value))

// The coordinator authenticated these row digests against the full vector.
// A stripe can see a sparse subsequence of any owner's history.
function jobId({rows,...input}:Omit<PartitionJob,'id'>) {
  return hash({...input, rows:rows.map(row=>row.digest)})
}

export async function runPartition(bucket:Bucket, job:PartitionJob, worker:string):Promise<PartitionProduct> {
  const started = Date.now()
  const {id,...input} = job
  const {scope,buckets,count,lane,rows,prior,heads,reset,compact} = input
  check(job.schema===1 && [1,4,16].includes(count) && Number.isInteger(lane) && lane>=0 &&
    lane<count && buckets>=count && buckets<=128 && buckets%count===0 && jobId(input)===id,
    'invalid projection assignment')
  const roster = new Map<string,Head>()
  for (const source of heads) {
    validateHead(source)
    check(scopeKey(scope)===scopeKey(source) && !roster.has(source.owner),'invalid projection roster')
    roster.set(source.owner,source)
  }
  const shards = assigned(job)
  const seen = new Map<string,bigint>()
  for (const row of rows) {
    verifyVersion(row)
    const source = roster.get(row.owner)
    const seq = BigInt(row.seq)
    check(scopeKey(row)===scopeKey(scope) && source && source.gen===row.gen &&
      source.epoch>=row.epoch && (source.epoch!==row.epoch || source.obj===row.obj) &&
      seq>(seen.get(row.owner)??0n) && seq<=BigInt(source.seq) &&
      shards.includes(shard(row.id,buckets)), 'wrong projection stripe')
    seen.set(row.owner,seq)
  }
  if (prior) check([...prior.docs,...prior.rels].every(p=>shards.includes(p.shard)), 'wrong projection base')
  const files = new PublicationFiles(bucket,undefined,job.overlap?4:1)
  const result = await project(files,scope,buckets,prior??undefined,rows,new Set(reset),compact,shards)
  const descriptor = {job:id,lane,shards,...result}
  return {...descriptor,digest:hash(descriptor),meter:{worker,...files.io(),elapsedMs:Date.now()-started}}
}

// R2 stores the SHA-256 supplied with each immutable Parquet PUT. Pin that
// checksum, ETag and size before accepting a new reference into the root.
async function validateUpload(files:Files, part:Part) {
  type Metadata = { size:number,etag:string,checksums:{sha256?:ArrayBuffer} }
  const bucket = files.bucket as Bucket & {head?(name:string):Promise<Metadata|null>}
  check(bucket.head,'missing projection checksum support')
  const meta = await bucket.head(part.name)
  files.charge(0)
  check(meta && meta.size===part.size && meta.etag===part.etag && meta.checksums.sha256,
    'unavailable: missing projection upload')
  const hex = Array.from(new Uint8Array(meta.checksums.sha256),v=>v.toString(16).padStart(2,'0')).join('')
  check(part.name.endsWith('/'+hex+'.parquet'),'unavailable: projection checksum mismatch')
}

function inspectProduct(job:PartitionJob, product:PartitionProduct) {
  const {meter,digest,...descriptor} = product
  check(descriptor.job===job.id && descriptor.lane===job.lane && hash(descriptor)===digest &&
    canonical(descriptor.shards)===canonical(assigned(job)), 'invalid projection descriptor')
  const uploads:Part[] = []
  const groupsByShard = groups(job.rows,row=>shard(row.id,job.buckets))
  for (const kind of ['docs','rels'] as const) {
    const names = new Set<string>()
    for (const part of descriptor[kind]) {
      check(descriptor.shards.includes(part.shard) && !names.has(part.name) &&
        part.name.startsWith(kind+'/') && /^(docs|rels)\/[0-9a-f]{64}\.parquet$/.test(part.name) &&
        part.etag && Number.isSafeInteger(part.size) && part.size<=16<<20 &&
        Number.isSafeInteger(part.rows) && part.rows>0 && part.rows<=32768 &&
        Number.isSafeInteger(part.footer) && part.footer>=8 && part.footer<=part.size,
        'invalid projection part')
      names.add(part.name)
    }
    for (const stripe of descriptor.shards) {
      const previous = job.prior?.[kind].filter(p=>p.shard===stripe) ?? []
      const parts = descriptor[kind].filter(p=>p.shard===stripe)
      const keys = new Set<string>()
      for (const row of groupsByShard.get(stripe)??[]) {
        if (kind==='docs') keys.add(docKey(row))
        else for (const {verb,ref} of row.rels) keys.add(JSON.stringify([row.type,row.id,verb,ref]))
      }
      const rewrite = job.compact || job.reset.length || (keys.size && previous.length>maxDeltas)
      if (!rewrite) {
        check(canonical(parts.slice(0,previous.length))===canonical(previous) &&
          parts.length===previous.length+Number(keys.size>0), 'missing projection prefix')
        if (!keys.size) continue
        check(parts.at(-1)!.rows===keys.size,'missing projection rows')
      } else {
        // Every old key (including a tombstone) survives absent a reset.
        const minimum = Math.max(keys.size,...(job.reset.length?[]:previous.map(p=>p.rows)))
        const maximum = previous.reduce((n,p)=>n+p.rows,keys.size)
        const rows = parts[0]?.rows??0
        check(parts.length<=1 && rows>=minimum && rows<=maximum,'incomplete projection compaction')
        if (!parts.length) continue
      }
      uploads.push(parts.at(-1)!)
      check(parts.at(-1)!.bloom1===undefined,'untrusted projection summary')
    }
  }
  return uploads
}

/** One barrier over disjoint logical shards. No projector can publish a head. */
export async function distribute(files:Files, scope:Scope, buckets:number, prior:Manifest|undefined,
  accepted:Version[], heads:Head[], reset:Set<string>, compact:boolean, pool:ProjectorPool, meter:ProjectionMeter) {
  const {count} = pool
  check([1,4,16].includes(count) && buckets>=count && buckets%count===0,'incompatible projection layout')
  const byLane = groups(accepted,row=>shard(row.id,buckets)%count)
  const jobs:PartitionJob[] = Array.from({length:count},(_,lane)=>{
    const mine = (p:Part)=>p.shard%count===lane
    const partial = prior ? {commit:prior.commit,docs:prior.docs.filter(mine),rels:prior.rels.filter(mine)} : null
    const input = {schema:1 as const,...(files.parallelReads>1 && {overlap:true as const}),
      scope:identity(scope),buckets,count,lane,prior:partial,
      rows:byLane.get(lane)??[],heads,reset:[...reset].sort(),compact}
    return {...input,id:jobId(input)}
  })
  const attempts = await Promise.allSettled(jobs.map(async job=>{
    const requestBytes = bytesOf(JSON.stringify(job))
    check(requestBytes<=8<<20,'projection request budget exceeded')
    meter.dispatches++
    const product = await pool.run(job)
    meter.partitions.push({...product.meter,lane:job.lane,changes:job.rows.length,
      requestBytes,replyBytes:bytesOf(JSON.stringify(product))})
    const uploads = inspectProduct(job,product)
    const width=count===1 ? files.parallelReads : 1
    for (let i=0;i<uploads.length;i+=width) {
      if (width===1) await validateUpload(files,uploads[i])
      else await join(uploads.slice(i,i+width).map(part=>validateUpload(files,part)))
    }
    return product
  }))
  meter.partitions.sort((a,b)=>a.lane-b.lane)
  const products = attempts.map(attempt=>{
    if (attempt.status==='rejected') throw attempt.reason
    return attempt.value
  })
  const coverage = new Set(products.flatMap(r=>r.shards))
  check(coverage.size===buckets && new Set(products.map(r=>r.meter.worker)).size===count,
    'incomplete projection coverage')
  // Stable sorting preserves the order of base + deltas within each stripe.
  const merge = (kind:'docs'|'rels')=>{
    const parts = products.flatMap(r=>r[kind])
    check(new Set(parts.map(p=>p.name)).size===parts.length,'duplicate projection fragment')
    return parts.sort((a,b)=>a.shard-b.shard)
  }
  return {docs:merge('docs'),rels:merge('rels')}
}
