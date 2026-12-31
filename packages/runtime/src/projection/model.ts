import type { Head, Scope, Version } from 'digital-objects/durable-contract'
import type { Match } from './targets.ts'

export interface Pin {
  scope: Scope
  heads: Head[]
  commit: string
}

export interface Doc extends Head {
  type: string
  id: string
  deleted: 0 | 1
  data: string
  content: string
  h: string
}

export interface Edge extends Head {
  type: string
  id: string
  deleted: 0 | 1
  verb: string
  ref: string
}

export type Query = { type?: string, includeDeleted?: boolean } & (
  | { kind:'point', id:string }
  | { kind:'where', where:Record<string,string|number|boolean|null> }
  | { kind:'outgoing', id?:string, verb?:string }
  | { kind:'incoming', target?:string, match?:Match, verb?:string }
)

export interface ReadOptions {
  asOf?: string[]
  atLeast?: Head[]
  maxBytes?: number
}

export interface PublishOptions {
  compact?: boolean
  reverse?: boolean
  failBeforeHead?: boolean
}

export interface Part {
  shard: number
  name: string
  etag: string
  size: number
  footer: number
  rows: number
  /** Optional versioned membership summary. Absence requires a scan. */
  bloom1?: string
}

export type ParallelReads = 1 | 4 | 8

// Only a successfully committed manifest may enter the time-travel archive.
export interface Manifest extends Pin {
  schema: 1
  parent: string | null
  proof: string | null
  buckets: number
  docs: Part[]
  rels: Part[]
}

export type ProjectorCount = 1 | 4 | 16

export interface PartitionJob {
  schema: 1
  overlap?: true
  scope: Scope
  heads: Head[]
  prior: Pick<Manifest,'commit'|'docs'|'rels'> | null
  reset: string[]
  compact: boolean
  buckets: number
  count: ProjectorCount
  lane: number
  rows: Version[]
  id: string
}

export interface ProjectionIO {
  reads: number
  bytes: number
  putAttempts: number
  putBytes: number
}

export interface PartitionProduct {
  job: string
  lane: number
  shards: number[]
  docs: Part[]
  rels: Part[]
  digest: string
  meter: ProjectionIO & { worker: string, elapsedMs: number }
}

// Keep the Worker binding implementation out of the portable reader.
export interface ProjectorPool {
  count: ProjectorCount
  run(job: PartitionJob): Promise<PartitionProduct>
}

export interface ProjectionMeter {
  scope: Scope
  // Source audit reads are a subset of coordinator reads, never additive.
  source: { owners:number, offered:number, accepted:number, auditMs:number, reads:number, bytes:number }
  coordinator: ProjectionIO
  partitions: (PartitionProduct['meter'] & {
    lane:number, changes:number, requestBytes:number, replyBytes:number
  })[]
  dispatches: number
  barrierMs: number
  commitMs: number
  reverseMs: number
  headCommitted: boolean
  complete: boolean
}

export interface Reverse {
  digest: string
  schema: 1
  scope: Scope
  coverage: string[]
  buckets: number
  parts: Part[]
}

export const counters = () => ({
  reads:0, bytes:0, metadataBytes:0, files:0, ranges:0, footerBytes:0, groups:0,
  indexedScopes:0, pendingFiles:0,
})
export type Stats = ReturnType<typeof counters>
export interface Answer { pins:Pin[], rows:(Doc|Edge)[], stats:Stats }

export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

// Wait for every dispatched operation, even if one fails. Otherwise a
// publication can continue writing after its caller has observed failure.
export async function join<const T extends readonly unknown[]>(tasks:T) {
  const done=await Promise.allSettled(tasks)
  return done.map(result=>{
    if (result.status==='rejected') throw result.reason
    return result.value
  }) as {-readonly [K in keyof T]: Awaited<T[K]>}
}

export function compare(a: string,b: string) { return a < b ? -1 : a > b ? 1 : 0 }
export const docKey = (r: Pick<Doc,'type'|'id'>) => JSON.stringify([r.type,r.id])
export const edgeKey = (r: Edge) => JSON.stringify([r.type,r.id,r.verb,r.ref])

// Zero-allocation UTF-8 byte length for both Node and workerd.
export function utf8Length(value: string): number {
  let bytes = 0
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) { bytes += 4; i++ }
      else bytes += 3
    } else bytes += 3
  }
  return bytes
}

// Hash routing is only an optimization. The reader always checks full identity.
export function shard(key: string, count: number) {
  let hash = 2166136261
  for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619)
  return (hash >>> 0) % count
}
