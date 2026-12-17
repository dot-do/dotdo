import type { Head, Scope } from 'digital-objects/durable-contract'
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
}

// Only a successfully committed manifest may enter the time-travel archive.
export interface Manifest extends Pin {
  schema: 1
  parent: string | null
  proof: string | null
  buckets: number
  docs: Part[]
  rels: Part[]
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

export function compare(a: string,b: string) { return a < b ? -1 : a > b ? 1 : 0 }
export const docKey = (r: Pick<Doc,'type'|'id'>) => JSON.stringify([r.type,r.id])
export const edgeKey = (r: Edge) => JSON.stringify([r.type,r.id,r.verb,r.ref])

// Hash routing is only an optimization. The reader always checks full identity.
export function shard(key: string, count: number) {
  let hash = 2166136261
  for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619)
  return (hash >>> 0) % count
}
