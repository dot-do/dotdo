import type {Space} from '../definition.ts'
import {Projection, type Bucket} from './index.ts'
import {check, utf8Length, type Answer, type ParallelReads, type Query, type ReadOptions} from './model.ts'

export type SessionOptions = ReadOptions & {asOf:string[]}
type Physical = {reads:number,bytes:number,metadataBytes:number,ranges:number,footerBytes:number}
export interface SessionResult {
  answers:Answer[]
  stats:Physical & {logicalReads:number,logicalBytes:number,hits:number,peak:number,rows:number,answerBytes:number}
}

// Keep the declaration used by Node clients independent of Worker globals.
type Span = {offset:number,length:number}
type ObjectData = {etag:string,size:number,range?:unknown,arrayBuffer?():Promise<ArrayBuffer>}
interface Source {
  get(name:string,options?:{range:Span,onlyIf:{etagMatches:string}}):Promise<ObjectData|null>
}

const limit = 32<<20
const responseLimit = 8<<20
const utf8Decoder = new TextDecoder('utf-8',{fatal:true})
const zero = ():Physical => ({reads:0,bytes:0,metadataBytes:0,ranges:0,footerBytes:0})
type Entry = {etag:string,size:number,offset:number,bytes:ArrayBuffer}

// One instance per invocation. Clients cannot address a file directly. Only
// Projection supplies the object names and ETags from verified manifests.
class SessionBucket implements Bucket {
  readonly source:Source
  readonly maxBytes:number
  readonly width:number
  readonly io = zero()
  readonly metadata = new Map<string,Entry|null>()
  readonly pendingMeta = new Map<string,Promise<Entry|null>>()
  readonly ranges = new Map<string,Entry[]>()
  readonly waiting:(()=>void)[] = []
  active = 0
  peak = 0

  constructor(source:Source,maxBytes:number,width:number) {
    this.source=source
    this.maxBytes=maxBytes
    this.width=width
  }

  async put():Promise<never> { throw Error('read_only_session') }

  private charge(bytes:number) {
    check(Number.isSafeInteger(bytes) && bytes>=0 && this.io.bytes+bytes<=this.maxBytes,
      'unavailable: session byte budget exceeded')
    this.io.bytes+=bytes
  }

  private async load(name:string,span?:Span,etag?:string):Promise<Entry|null> {
    if (this.active===this.width) await new Promise<void>(resolve=>this.waiting.push(resolve))
    else this.active++
    try {
      this.peak=Math.max(this.peak,this.active)
      check(this.io.reads<900,'unavailable: session read budget exceeded')
      if (span) this.charge(span.length)
      this.io.reads++
      const file = span ? await this.source.get(name,{range:span,onlyIf:{etagMatches:etag!}}) : await this.source.get(name)
      if (!file) return null
      check(file.arrayBuffer,'unavailable: changed session object')
      const offset=span?.offset??0
      if (span) {
        const range=file.range as Span|undefined
        check(file.etag===etag && range?.offset===offset && range.length===span.length &&
          offset+span.length<=file.size,'unavailable: changed session range')
        this.io.ranges++
      } else {
        this.charge(file.size)
        this.io.metadataBytes+=file.size
      }
      const bytes=await file.arrayBuffer()
      check(bytes.byteLength===(span?.length??file.size),'unavailable: short session object')
      if (span && offset+bytes.byteLength===file.size) {
        check(bytes.byteLength>=8,'unavailable: short Parquet footer')
        const footer=new DataView(bytes).getUint32(bytes.byteLength-8,true)+8
        check(footer<=bytes.byteLength,'unavailable: incomplete Parquet footer')
        this.io.footerBytes+=footer
      }
      return {etag:file.etag,size:file.size,offset,bytes}
    } finally {
      const next=this.waiting.shift()
      if (next) next()
      else this.active--
    }
  }

  async get(name:string,options?:Parameters<Bucket['get']>[1]) {
    const span=options?.range
    let entry:Entry|null|undefined
    if (!options) {
      if (this.metadata.has(name)) entry=this.metadata.get(name)
      else {
        let inflight=this.pendingMeta.get(name)
        if (!inflight) {
          inflight=this.load(name).then(value=>{
            this.metadata.set(name,value)
            this.pendingMeta.delete(name)
            return value
          },err=>{
            this.pendingMeta.delete(name)
            throw err
          })
          this.pendingMeta.set(name,inflight)
        }
        entry=await inflight
      }
    } else {
      check('etagMatches' in options.onlyIf,'unavailable: unpinned session range')
      const etag=options.onlyIf.etagMatches
      const {offset,length}=options.range
      check(Number.isSafeInteger(offset) && offset>=0 && Number.isSafeInteger(length) && length>0,
        'unavailable: invalid session range')
      const entries=this.ranges.get(name)??[]
      if (!this.ranges.has(name)) this.ranges.set(name,entries)
      entry=entries.find(r=>r.etag===etag && offset>=r.offset && offset+length<=r.offset+r.bytes.byteLength)
      if (!entry) {
        entry=await this.load(name,options.range,etag)
        if (entry) entries.push(entry)
      }
    }
    if (!entry) return null
    const {size,etag,bytes,offset}=entry
    const start=(span?.offset??0)-offset
    const end=start+(span?.length??size)
    return {size,etag,range:span,
      arrayBuffer:async()=>bytes.slice(start,end),
      text:async()=>utf8Decoder.decode(new Uint8Array(bytes,start,end-start))}
  }
}

/** The gateway authorizes every scope before entry and verifies the complete
 * historical vector against pending recovery and grant expiry before return.
 * An explicit vector avoids silently mixing per-kind rollback defaults. */
export async function querySession(bucket:Source, spaces:Space[], queries:Query[], options:SessionOptions,
  parallelReads:ParallelReads=4):Promise<SessionResult> {
  check(Array.isArray(queries) && queries.length>0 && queries.length<=8,'invalid_session_size')
  check(Array.isArray(spaces) && spaces.length && Array.isArray(options?.asOf) &&
    options.asOf.length===spaces.length,'incomplete asOf vector')
  const maxBytes=options.maxBytes??limit
  check(Number.isSafeInteger(maxBytes) && maxBytes>0 && maxBytes<=limit,'invalid_session_budget')
  const [allowed,probes,cut]=structuredClone([spaces,queries,options] as const)
  const cache=new SessionBucket(bucket,maxBytes,parallelReads)
  const projection=new Projection(cache,{parallelReads})
  const answers:Answer[]=[]
  let logicalReads=0,logicalBytes=0,rows=0,answerBytes=0
  // Order is deliberate. A scan can satisfy a subsequent point's contained
  // ranges. Parallelism stays inside each query with one shared I/O budget.
  for (const query of probes) {
    const before={...cache.io}
    const answer=await projection.query(allowed,query,cut)
    for (const [i,pin] of answer.pins.entries()) {
      const owners=new Set(pin.heads.map(h=>h.owner))
      check(pin.commit===cut.asOf[i] && owners.size===allowed[i].owners.length &&
        allowed[i].owners.every(o=>owners.has(o)),'unavailable: incomplete roster')
    }
    logicalReads+=answer.stats.reads
    logicalBytes+=answer.stats.bytes
    // Allocate each GET to its first consumer. Ordinary callers can continue
    // summing response stats without charging later cache hits a second time.
    for (const key of Object.keys(before) as (keyof Physical)[]) answer.stats[key]=cache.io[key]-before[key]
    rows+=answer.rows.length
    check(rows<=32768,'unavailable: session row budget exceeded')
    // Count the encoded answer without first materializing an unbounded
    // JSON string for a highly compressible set of large documents.
    answerBytes+=utf8Length(JSON.stringify({...answer,rows:[]}))+Math.max(0,answer.rows.length-1)
    check(answerBytes<=responseLimit,'unavailable: session response budget exceeded')
    for (const row of answer.rows) {
      answerBytes+=utf8Length(JSON.stringify(row))
      check(answerBytes<=responseLimit,'unavailable: session response budget exceeded')
    }
    answers.push(answer)
  }
  return {answers,stats:{...cache.io,logicalReads,logicalBytes,hits:logicalReads-cache.io.reads,
    peak:cache.peak,rows,answerBytes}}
}
