import { createHash } from 'node:crypto'
import { parquetMetadataAsync, parquetReadObjects, type ParquetQueryFilter } from 'hyparquet'
import { coalesceByteRanges, parquetPlan } from 'hyparquet/src/plan.js'
import { parquetWriteBuffer } from 'hyparquet-writer'
import { sha256 } from 'digital-objects/durable-contract'
import { check, counters, type Doc, type Edge, type ParallelReads, type Part } from './model.ts'

// Common subset of the managed binding and Miniflare's Node-facing bucket.
type Meta = {etag:string,size:number}
type Body = Meta & {text():Promise<string>,arrayBuffer():Promise<ArrayBuffer>,range?:R2Range}
type Condition = {etagMatches:string}|{etagDoesNotMatch:'*'}
export interface Bucket {
  get(name:string):Promise<Body|null>
  get(name:string,options:{range:{offset:number,length:number},onlyIf:Condition}):Promise<Meta|Body|null>
  put(name:string,data:ArrayBuffer|string,options:{onlyIf:Condition,sha256?:string}):Promise<Meta|null>
}

const digest = (bytes: ArrayBuffer) => createHash('sha256').update(new Uint8Array(bytes)).digest('hex')
const createOnly = { etagDoesNotMatch:'*' } as const

export class Files {
  readonly bucket: Bucket
  readonly stats = counters()
  readonly maxBytes: number
  readonly parallelReads: ParallelReads
  constructor(bucket: Bucket, maxBytes = 32 << 20, parallelReads:ParallelReads = 1) {
    check(Number.isSafeInteger(maxBytes) && maxBytes > 0, 'invalid read budget')
    this.bucket = bucket
    this.maxBytes = maxBytes
    this.parallelReads = parallelReads
  }

  charge(bytes:number) {
    this.stats.bytes += bytes
    this.stats.reads++
    check(this.stats.bytes <= this.maxBytes && this.stats.reads <= 900, 'unavailable: read budget exceeded')
  }

  async metadata<T>(name:string, hash?:string) {
    const file = await this.bucket.get(name)
    this.charge(file?.size ?? 0)
    if (!file) return null
    this.stats.metadataBytes += file.size
    const text = await file.text()
    if (hash) check(sha256(text) === hash, 'unavailable: changed metadata')
    return { value:JSON.parse(text) as T, etag:file.etag }
  }

  async cas(name:string, data:object|string, prior?:string) {
    const onlyIf = prior ? {etagMatches:prior} : createOnly
    const body = typeof data === 'string' ? data : JSON.stringify(data)
    const file = await this.bucket.put(name, body, {onlyIf})
    check(file, 'unavailable: concurrent publication, retry')
  }

  // Lost responses and attempts abandoned before the head switch can leave
  // identical objects in place. Verify their bytes before reusing them.
  async immutable(name:string, bytes:ArrayBuffer|string, sha:string) {
    const file = await this.bucket.put(name, bytes, {sha256:sha,onlyIf:createOnly})
    if (file) return file
    const existing = await this.bucket.get(name)
    this.charge(existing?.size ?? 0)
    check(existing && digest(await existing.arrayBuffer()) === sha, 'unavailable: changed immutable object')
    return existing
  }

  async put(kind:'docs'|'rels'|'reverse', shard:number, rows:(Doc|Edge)[]):Promise<Part> {
    check(rows.length && rows.length <= 32768, 'unavailable: partition row budget exceeded')
    const names = Object.keys(rows[0]) as (keyof Doc | keyof Edge)[]
    const bytes = parquetWriteBuffer({
      columnData:names.map(name => ({
        name, nullable:false, type:name === 'deleted' ? 'INT32' : name === 'gen' || name === 'epoch' ? 'DOUBLE' : 'STRING',
        data:rows.map(row => (row as Doc & Edge)[name]),
      })),
      rowGroupSize:256, statisticsTruncateLength:64, offsetIndex:false,
    })
    check(bytes.byteLength <= 16 << 20, 'unavailable: partition byte budget exceeded')
    const sha = digest(bytes)
    const name = kind + '/' + sha + '.parquet'
    const {etag,size} = await this.immutable(name,bytes,sha)
    const footer = new DataView(bytes).getUint32(size - 8,true) + 8
    return {name,shard,etag,size,footer,rows:rows.length}
  }

  async read<T extends Doc|Edge>(part:Part, filter?:ParquetQueryFilter):Promise<T[]> {
    const stats = this.stats
    const {size,etag,name,footer} = part
    const slice = async (offset:number, end = size) => {
      const length = end - offset
      this.charge(length)
      stats.ranges++
      const file = await this.bucket.get(name, {range:{offset,length}, onlyIf:{etagMatches:etag}})
      check(file && 'arrayBuffer' in file && file.etag === etag && file.size === size &&
        file.range && 'offset' in file.range && file.range.offset === offset && file.range.length === length,
        'unavailable: missing or changed Parquet fragment')
      const bytes = await file.arrayBuffer()
      check(bytes.byteLength === length, 'unavailable: short range')
      return bytes
    }
    stats.files++
    // Our writer lays out contiguous column chunks between the four-byte
    // header and the footer. Unfiltered reads need all those bytes. Combine
    // them with the footer in one request at the same byte cost.
    const large = size>65536
    const full = large && this.parallelReads>1 && (!filter || !Object.keys(filter).length)
    const body = full ? await slice(4) : undefined
    const file = !large ? await slice(0) : body ? {byteLength:size,slice(start:number,end=size) {
      check(start>=4 && end<=size,'unavailable: unexpected Parquet range')
      return body.slice(start-4,end-4)
    }} : {byteLength:size,slice}
    const metadata = await parquetMetadataAsync(file,{initialFetchSize:footer})
    stats.footerBytes += footer
    stats.groups += metadata.row_groups.length
    check(metadata.num_rows === BigInt(part.rows), 'unavailable: unexpected row count')
    if (this.parallelReads>1 && large && !full) {
      // Hyparquet normally issues all row-group GETs concurrently. Merge
      // touching ranges only, retaining point pruning and exact byte budgets.
      // Issue disjoint ranges serially per file. fold bounds concurrent files.
      const {fetches} = parquetPlan({file,metadata,filter,rowFormat:'object'})
      const buffers:{startByte:number,endByte:number,bytes:ArrayBuffer}[] = []
      for (const {startByte,endByte} of coalesceByteRanges(fetches)) {
        buffers.push({startByte,endByte,bytes:await slice(startByte,endByte)})
      }
      const cached = {byteLength:size,slice(start:number,end=size):ArrayBuffer {
        const range = buffers.find(b=>b.startByte<=start && end<=b.endByte)
        check(range,'unavailable: unexpected Parquet range')
        return range.bytes.slice(start-range.startByte,end-range.startByte)
      }}
      return await parquetReadObjects({file:cached,metadata,filter}) as T[]
    }
    return await parquetReadObjects({file,metadata,filter}) as T[]
  }
}
