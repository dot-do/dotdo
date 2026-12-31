import { scopeKey, type Head, type Scope, type Version } from 'digital-objects/durable-contract'
import { audit, commit, prepareCommit, covered, identity, latest, pinOf, writeProof } from './audit.ts'
import { Files, type Bucket } from './files.ts'
import { check, compare, join, docKey, edgeKey, shard, type Answer, type Doc, type Edge, type Manifest,
  type Pin, type PublishOptions, type Query, type ReadOptions } from './model.ts'
import type { ParallelReads, ProjectionMeter, ProjectorPool } from './model.ts'
import { distribute, fold, indexReverse, prepareReverse, project, prune, PublicationFiles, reverseState, reverseTail, summarize } from './parts.ts'
import { matchTarget } from './targets.ts'

export type { Bucket } from './files.ts'
export type { Answer, Doc, Edge, Pin, PublishOptions, Query, ReadOptions, Stats,
  ParallelReads, ProjectionMeter, ProjectorCount, ProjectorPool } from './model.ts'
export { GapError, type Missing } from './audit.ts'

function validate(query:Query) {
  const fields = ['type','includeDeleted','kind']
  switch (query.kind) {
    case 'point':
      fields.push('id')
      check(!!query.id,'invalid point selector')
      break
    case 'where':
      fields.push('where')
      check(query.where && typeof query.where === 'object' && !Array.isArray(query.where) &&
        Object.values(query.where).every(v => v === null || typeof v === 'boolean' ||
          typeof v === 'string' || (Number.isFinite(v) && (!Number.isInteger(v) || Number.isSafeInteger(v)))),
        'invalid equality selector')
      break
    case 'outgoing':
      fields.push('id','verb')
      break
    case 'incoming':
      fields.push('target','verb','match')
      if (query.target !== undefined) matchTarget(query.target,query.match)
      else check(query.match === undefined,'URL match requires target')
      break
    default: throw Error('invalid query kind')
  }
  for (const [name,value] of Object.entries(query)) {
    check(fields.includes(name) && (name === 'where' || (name === 'includeDeleted' ?
      typeof value === 'boolean' : typeof value === 'string' && value.length > 0)), 'invalid query field '+name)
  }
}

async function select(files:Files, pin:Manifest, query:Query):Promise<(Doc|Edge)[]> {
  const {scope} = pin
  const accept = (r:Doc|Edge) => (!query.type || query.type === r.type) && (query.includeDeleted || !r.deleted)
  if (query.kind === 'point' || query.kind === 'where') {
    const id = query.kind === 'point' ? query.id : undefined
    let parts = id ? pin.docs.filter(p => p.shard === shard(id,pin.buckets)) : pin.docs
    if (files.parallelReads>1) parts = prune(parts,query)
    // A typed point selector specifies the complete primary key [type, id].
    // Scan newest-first and stop on the first match (including a tombstone).
    if (query.kind === 'point' && query.type) {
      const filter = {id:{$eq:id!},type:{$eq:query.type}}
      for (let i = parts.length - 1; i >= 0; i--) {
        const rows = await files.read<Doc>(parts[i],filter)
        const hit = rows.find(row => {
          check(scopeKey(row) === scopeKey(scope), 'unavailable: wrong fragment scope')
          return row.id === id && row.type === query.type
        })
        if (hit) return query.includeDeleted || !hit.deleted ? [hit] : []
      }
      return []
    }
    const docs = await fold<Doc>(files,scope,parts,id ? {id:{$eq:id}} : undefined)
    const predicates = query.kind === 'where' ? Object.entries(query.where) : []
    // A non-key predicate can change on update. Apply it only after selecting
    // the latest row, or a stale match can reappear from an earlier fragment.
    return [...docs.values()].filter(row => {
      if (!accept(row) || (id && id !== row.id)) return false
      if (!predicates.length) return true
      const data = row.data ? JSON.parse(row.data) : {}
      return predicates.every(([k,v]) => Object.hasOwn(data,k) && data[k] === v)
    }).sort((a,b) => compare(docKey(a),docKey(b)))
  }
  const target = query.kind === 'incoming' && query.target ? matchTarget(query.target,query.match) : undefined
  let parts = pin.rels
  if (query.kind === 'incoming') {
    const {index,pending} = await reverseTail(files,pin)
    files.stats.pendingFiles += pending.length
    if (index) files.stats.indexedScopes++
    const indexed = index?.parts.filter(p => !target || p.shard === shard(target.host,index.buckets)) ?? []
    parts = [...indexed,...pending]
  }
  const id = query.kind === 'outgoing' ? query.id : undefined
  if (id) parts = parts.filter(p => p.shard === shard(id,pin.buckets))
  if (files.parallelReads>1) parts = prune(parts,query)
  const filter = { ...(id && {id:{$eq:id}}), ...(query.verb && {verb:{$eq:query.verb}}) }
  const edges = await fold<Edge>(files,scope,parts,filter)
  return [...edges.values()].filter(r => accept(r) && (!id || id === r.id) &&
    (!query.verb || query.verb === r.verb) && (!target || target.test(r.ref)))
    .sort((a,b) => compare(edgeKey(a),edgeKey(b)))
}

export class Projection {
  readonly bucket:Bucket
  readonly buckets:number
  readonly reverseBuckets:number
  readonly parallelReads:ParallelReads
  readonly overlap:boolean
  readonly projectors?:ProjectorPool
  readonly onProjection?:(meter:ProjectionMeter)=>void
  constructor(bucket:Bucket, {projectors,buckets = projectors ? 16 : 1,reverseBuckets = 4,onProjection,parallelReads=1,overlap=false}:{
    overlap?:boolean
    buckets?:number,reverseBuckets?:number,parallelReads?:ParallelReads,projectors?:ProjectorPool,onProjection?:(meter:ProjectionMeter)=>void
  } = {}) {
    check([buckets,reverseBuckets].every(n => Number.isInteger(n) && n >= 1 && n <= 128), 'invalid partition count')
    this.bucket = bucket
    this.buckets = buckets
    this.reverseBuckets = reverseBuckets
    check([1,4,8].includes(parallelReads),'invalid read concurrency')
    this.parallelReads = parallelReads
    this.overlap = overlap
    this.projectors = projectors
    this.onProjection = onProjection
  }

  async publish(scope:Scope, expected:Head[], rows:Version[], options:PublishOptions = {}):Promise<Pin> {
    const files = new PublicationFiles(this.bucket,undefined,this.overlap?4:1)
    const start = Date.now()
    const meter:ProjectionMeter = {
      scope:identity(scope), source:{owners:expected.length,offered:rows.length,accepted:0,auditMs:0,reads:0,bytes:0},
      coordinator:files.io(), partitions:[],dispatches:0,barrierMs:0,commitMs:0,reverseMs:0,
      headCommitted:false,complete:false,
    }
    let phase:'auditMs'|'barrierMs'|'commitMs'|'reverseMs' = 'auditMs'
    let phaseStart = start
    const finishPhase = () => {
      const end = Date.now()
      if (phase==='auditMs') {
        meter.source.auditMs = end-phaseStart
        meter.source.reads = files.stats.reads
        meter.source.bytes = files.stats.bytes
      } else meter[phase] = end-phaseStart
      phaseStart = end
    }
    try {
      const prior = await latest(files,scope)
      const old = prior?.value
      const {heads,accepted,reset} = await audit(files,scope,expected,rows,old)
      finishPhase()
      meter.source.accepted = accepted.length
      let manifest:Manifest
      let reverse:Awaited<ReturnType<typeof prepareReverse>>
      if (old && !accepted.length && !options.compact && JSON.stringify(heads) === JSON.stringify(old.heads)) {
        manifest = old
      } else {
        const buckets = old?.buckets ?? this.buckets
        phase = 'barrierMs'
        const fragments = this.projectors
          ? distribute(files,scope,buckets,old,accepted,heads,reset,!!options.compact,this.projectors,meter)
          : project(files,scope,buckets,old,accepted,reset,!!options.compact)
        // The archive stores only the previous visible root. The proof and
        // parts are content-addressed. No head can advance on partial success.
        const [{docs,rels},readyProof,prepared,snapshot]=this.overlap
          ? await join([fragments,writeProof(files,accepted,old),prepareCommit(files,prior),
            options.reverse===false?undefined:reverseState(files,scope)])
          : [await fragments,undefined,undefined,undefined]
        if (this.parallelReads>1) summarize({docs,rels},old,buckets,accepted)
        finishPhase()
        phase = 'commitMs'
        const proof = readyProof===undefined ? await writeProof(files,accepted,old) : readyProof
        check(!options.failBeforeHead,'injected failure before publication')
        const payload={schema:1 as const,scope:identity(scope),heads,proof,buckets,docs,rels,parent:old?.commit ?? null}
        const publish=async()=>{
          const result=prepared ? await prepared(payload) : await commit(files,prior,payload)
          meter.headCommitted=true
          return result
        }
        if (this.overlap && options.reverse!==false) {
          // Only immutable work may run alongside the main CAS. The reverse
          // CAS is retained until the scoped source head is durable.
          const result=await join([publish(),prepareReverse(files,payload,this.reverseBuckets,false,snapshot)])
          manifest=result[0]
          reverse=result[1]
        } else manifest=await publish()
        finishPhase()
      }
      // One central reverse builder preserves the exact fallback over the flat
      // outgoing manifest regardless of projector count or interrupted indexing.
      phase = 'reverseMs'
      if (this.overlap && meter.headCommitted) await reverse?.()
      else if (options.reverse !== false) await indexReverse(files,manifest,this.reverseBuckets,false)
      meter.complete = true
      return pinOf(manifest)
    } finally {
      finishPhase()
      meter.coordinator = files.io()
      this.onProjection?.(meter)
    }
  }

  async pin(scope:Scope, commit?:string):Promise<Pin> {
    const pin = await latest(new Files(this.bucket),scope,commit)
    check(pin,'unavailable: unpublished scope')
    return pinOf(pin.value)
  }

  async compactReverse(scope:Scope):Promise<void> {
    const files = new Files(this.bucket)
    const pin = await latest(files,scope)
    check(pin,'unavailable: unpublished scope')
    await indexReverse(files,pin.value,this.reverseBuckets,true)
  }

  // allowed is the complete server-authorized set, never inferred from a
  // public target, requested source subset or an asOf token.
  async query(allowed:Scope[], query:Query, options:ReadOptions = {}):Promise<Answer> {
    validate(query)
    check(Array.isArray(allowed) && allowed.length &&
      new Set(allowed.map(scopeKey)).size === allowed.length, 'complete unique scopes required')
    const {asOf,atLeast} = options
    check(asOf === undefined || (Array.isArray(asOf) && asOf.length === allowed.length &&
      Array.from(asOf).every(hash => typeof hash === 'string')), 'incomplete asOf vector')
    const scopes = new Set(allowed.map(scopeKey))
    check(atLeast === undefined || (Array.isArray(atLeast) && atLeast.length &&
      atLeast.every(h => scopes.has(scopeKey(h)))), 'wrong receipt scope')
    const files = new Files(this.bucket,options.maxBytes,this.parallelReads)
    const pins:Manifest[] = []
    if (this.parallelReads > 1 && allowed.length > 1) {
      for (let i = 0; i < allowed.length; i += this.parallelReads) {
        const slice = allowed.slice(i, i + this.parallelReads)
        const wave = await join(slice.map(async (scope, offset) => {
          const pin = await latest(files,scope,asOf?.[i + offset])
          check(pin,'unavailable: unpublished scope')
          if (atLeast) await covered(files,pin.value,atLeast.filter(r => scopeKey(r) === scopeKey(scope)))
          return pin.value
        }))
        pins.push(...wave)
      }
    } else {
      for (const [i,scope] of allowed.entries()) {
        const pin = await latest(files,scope,asOf?.[i])
        check(pin,'unavailable: unpublished scope')
        if (atLeast) await covered(files,pin.value,atLeast.filter(r => scopeKey(r) === scopeKey(scope)))
        pins.push(pin.value)
      }
    }
    const rows:(Doc|Edge)[] = []
    if (this.parallelReads > 1 && pins.length > 1) {
      for (let i = 0; i < pins.length; i += this.parallelReads) {
        const wave = await join(pins.slice(i, i + this.parallelReads).map(pin => select(files,pin,query)))
        for (const chunk of wave) {
          rows.push(...chunk)
          check(rows.length <= 32768,'unavailable: combined row budget exceeded')
        }
      }
    } else {
      for (const pin of pins) {
        rows.push(...await select(files,pin,query))
        check(rows.length <= 32768,'unavailable: combined row budget exceeded')
      }
    }
    return {pins:pins.map(pinOf),rows,stats:files.stats}
  }
}
