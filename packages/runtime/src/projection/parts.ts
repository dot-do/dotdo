import { scopeKey, sha256, type Scope, type Version } from 'digital-objects/durable-contract'
import type { ParquetQueryFilter } from 'hyparquet'
import { head, root } from './audit.ts'
import type { Files } from './files.ts'
import { check, compare, docKey, edgeKey, shard, type Doc, type Edge, type Manifest, type Part, type Reverse } from './model.ts'
import { urlTarget } from './targets.ts'

const keyOf = (row:Doc|Edge) => 'verb' in row ? edgeKey(row) : docKey(row)
const host = (ref:string) => urlTarget(ref)?.host ?? ref
export const maxDeltas = 4

export async function fold<T extends Doc|Edge>(files:Files, scope:Scope, parts:Part[], filter?:ParquetQueryFilter) {
  const winners = new Map<string,T>()
  for (const part of parts) {
    for (const row of await files.read<T>(part,filter)) {
      check(scopeKey(row) === scopeKey(scope), 'unavailable: wrong fragment scope')
      winners.set(keyOf(row),row)
      check(winners.size <= 32768,'unavailable: row budget exceeded')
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
  partition:number, parts:Part[], delta:Map<string,T>, compact:boolean, reset?:Set<string>) {
  if (!delta.size && !compact) return parts
  let winners = delta
  if (parts.length && (compact || parts.length > maxDeltas)) {
    winners = await fold<T>(files,scope,parts)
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
export async function project(files:Files, scope:Scope, buckets:number, prior:Manifest|undefined,
  accepted:Version[], reset:Set<string>, compact:boolean) {
  const docs:Part[] = [], rels:Part[] = []
  const work = groups(accepted,row => shard(row.id,buckets))
  const rewrite = compact || reset.size > 0
  for (let i = 0; i < buckets; i++) {
    const batch = work.get(i) ?? []
    const oldDocs = prior?.docs.filter(part => part.shard === i) ?? []
    const oldEdges = prior?.rels.filter(part => part.shard === i) ?? []
    if (!rewrite && !batch.length) {
      docs.push(...oldDocs)
      rels.push(...oldEdges)
      continue
    }
    const writers = new Map<string,string>()
    // Changes in one shard cannot hide ownership violations in older runs.
    if (batch.length && oldDocs.length) {
      const ids = [...new Set(batch.map(row => row.id))]
      const filter = ids.length <= 64 ? {id:{$in:ids}} : undefined
      for (const [key,doc] of await fold<Doc>(files,scope,oldDocs,filter)) writers.set(key,doc.owner)
    }
    const deletes = new Set(batch.filter(row => row.deleted).map(docKey))
    const live = new Map<string,Set<string>>()
    if (deletes.size) {
      for (const [key,edge] of await fold<Edge>(files,scope,oldEdges)) {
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
    docs.push(...await append(files,scope,'docs',i,oldDocs,changedDocs,rewrite,reset))
    rels.push(...await append(files,scope,'rels',i,oldEdges,changedEdges,rewrite,reset))
  }
  return {docs,rels}
}

const reverseKey = (scope:Scope) => 'reverse/heads/'+root(scope)+'.json'

// An exact prefix per shard is a proof that only the suffix needs reconciling.
// If any covered file was folded away (or a pin predates the reverse root),
// ignore that root entirely. Never overlay an incompatible old generation.
export async function reverseTail(files:Files, pin:Manifest) {
  const reverse = await files.metadata<Reverse>(reverseKey(pin.scope))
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

export async function indexReverse(files:Files, pin:Manifest, buckets:number, compact:boolean) {
  const {scope} = pin
  const {etag,index,pending} = await reverseTail(files,pin)
  const rebuild = compact || !index || index.buckets !== buckets
  if (!rebuild && !pending.length) return
  const updates = await fold<Edge>(files,scope,rebuild ? pin.rels : pending)
  const work = groups([...updates.values()],edge => shard(host(edge.ref),buckets))
  const parts:Part[] = []
  for (let i = 0; i < buckets; i++) {
    const prior = rebuild ? [] : index.parts.filter(part => part.shard === i)
    const delta = new Map((work.get(i) ?? []).map(edge => [edgeKey(edge),edge]))
    parts.push(...await append(files,scope,'reverse',i,prior,delta,false))
  }
  const payload = {schema:1 as const,scope,buckets,coverage:pin.rels.map(p => p.name),parts}
  const next:Reverse = {...payload,digest:sha256(JSON.stringify(payload))}
  await files.cas(reverseKey(scope),next,etag)
}
