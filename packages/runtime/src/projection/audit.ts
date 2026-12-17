import { scopeKey, sha256, validateHead, validateScope, verifyVersion, ZERO,
  type Head, type Scope, type Version } from 'digital-objects/durable-contract'
import { check, compare, type Manifest, type Pin } from './model.ts'
import type { Files } from './files.ts'

export function identity({tenant,env,ns,branch,variant}:Scope):Scope {
  return {tenant,env,ns,branch,variant}
}
export function head(row:Head):Head {
  const {owner,obj,epoch,gen,seq,digest} = row
  return {...identity(row),owner,obj,epoch,gen,seq,digest}
}
export function pinOf({scope,heads,commit}:Manifest):Pin { return {scope,heads,commit} }
export function root(scope:Scope) {
  validateScope(scope)
  return sha256(scopeKey(scope))
}
const archived = (commit:string) => 'commits/' + commit + '.json'
const hashes = (proof:string) => 'audit/' + proof + '.json'
const hash = (value:unknown) => sha256(JSON.stringify(value))

export async function latest(files:Files, scope:Scope, asOf?:string) {
  if (asOf !== undefined) check(typeof asOf === 'string' && /^[a-f0-9]{64}$/.test(asOf), 'invalid commit')
  let file = await files.metadata<Manifest>('heads/'+root(scope)+'.json')
  if (asOf !== undefined && file?.value.commit !== asOf) {
    file = await files.metadata<Manifest>(archived(asOf))
    check(file?.value.commit === asOf, 'unavailable: unknown commit')
  }
  if (!file) return null
  const {commit,...payload} = file.value
  check(file.value.schema === 1 && scopeKey(file.value.scope) === scopeKey(scope) && hash(payload) === commit,
    'unavailable: invalid manifest or scope')
  return file
}

export async function commit(files:Files, prior:{value:Manifest,etag:string}|null, payload:Omit<Manifest,'commit'>) {
  const manifest = {...payload,commit:hash(payload)}
  // Archive only a root that was previously visible. Speculative fragments
  // from a lost publication race cannot be addressed via asOf.
  if (prior) {
    const data = JSON.stringify(prior.value)
    await files.immutable(archived(prior.value.commit),data,sha256(data))
  }
  await files.cas('heads/'+root(payload.scope)+'.json',manifest,prior?.etag)
  return manifest
}

type Interval = {owner:string,gen:number,first:string,digests:string[]}

// The head stays bounded even as the log grows. Historical receipt proofs
// live in immutable per-publication pages, outside the query hot path.
export async function writeProof(files:Files, rows:Version[]) {
  if (!rows.length) return null
  const intervals:Interval[] = []
  for (const {owner,gen,seq,digest} of rows) {
    let interval = intervals.at(-1)
    if (!interval || interval.owner !== owner) {
      interval = {owner,gen,first:seq,digests:[]}
      intervals.push(interval)
    }
    interval.digests.push(digest)
  }
  const text = JSON.stringify(intervals)
  const proof = sha256(text)
  await files.immutable(hashes(proof),text,proof)
  return proof
}

export async function covered(files:Files, manifest:Manifest, required:Head[]) {
  const heads = new Map(manifest.heads.map(h => [h.owner,h]))
  let pending = required.filter(r => {
    validateHead(r)
    const h = heads.get(r.owner)
    check(scopeKey(r) === scopeKey(manifest.scope) && h && h.gen === r.gen && h.epoch >= r.epoch &&
      (h.epoch !== r.epoch || h.obj === r.obj) && BigInt(h.seq) >= BigInt(r.seq),
      'unavailable: required source position not covered')
    if (r.seq === h.seq) check(h.digest === r.digest, 'unavailable: conflicting receipt digest')
    return r.seq !== '0' && r.seq !== h.seq
  })
  while (pending.length) {
    if (manifest.proof) {
      const page = await files.metadata<Interval[]>(hashes(manifest.proof),manifest.proof)
      check(page, 'unavailable: missing receipt proof')
      const byOwner = new Map(page.value.map(i => [i.owner,i]))
      pending = pending.filter(r => {
        const interval = byOwner.get(r.owner)
        if (!interval || interval.gen !== r.gen || BigInt(r.seq) < BigInt(interval.first)) return true
        const index = Number(BigInt(r.seq) - BigInt(interval.first))
        check(interval.digests[index] === r.digest, 'unavailable: conflicting historical digest')
        return false
      })
    }
    if (pending.length) {
      check(manifest.parent, 'unavailable: missing receipt history')
      const parent = await latest(files,manifest.scope,manifest.parent)
      check(parent, 'unavailable: missing parent manifest')
      manifest = parent.value
    }
  }
}

export interface Missing { owner:string, gen:number, first:string, last:string }
export class GapError extends Error {
  readonly missing: Missing[]
  constructor(missing:Missing[]) {
    super('unavailable: missing source intervals '+JSON.stringify(missing))
    this.missing = missing
  }
}

// expected is supplied by the authoritative roster, including idle sources.
// Sink rows alone can never prove a missing suffix or missing entire owner.
export async function audit(files:Files, scope:Scope, expected:Head[], batch:Version[], prior?:Manifest) {
  check(Array.isArray(expected) && expected.length && Array.isArray(batch), 'missing source roster or batch')
  const sources = new Map<string,Head>()
  for (const h of expected) {
    validateHead(h)
    check(scopeKey(h) === scopeKey(scope) && !sources.has(h.owner), 'wrong scope or duplicate source')
    sources.set(h.owner,head(h))
  }
  const previous = new Map(prior?.heads.map(h => [h.owner,h]))
  const reset = new Set<string>()
  for (const old of previous.values()) {
    const h = sources.get(old.owner)
    check(h && h.gen >= old.gen && h.epoch >= old.epoch && (h.epoch > old.epoch || h.obj === old.obj),
      'missing source or route regression')
    if (h.gen > old.gen) reset.add(old.owner)
    else check(BigInt(h.seq) >= BigInt(old.seq), 'source regression')
  }
  const rows = new Map<string, Map<string,Version>>()
  for (const row of batch) {
    verifyVersion(row)
    const h = sources.get(row.owner)
    check(h && scopeKey(row) === scopeKey(scope) && h.gen === row.gen && h.epoch >= row.epoch &&
      (h.epoch !== row.epoch || h.obj === row.obj) && BigInt(row.seq) <= BigInt(h.seq),
      'unexpected source, scope or position')
    let run = rows.get(h.owner)
    if (!run) rows.set(h.owner,run = new Map())
    check(!run.has(row.seq) || run.get(row.seq)?.digest === row.digest, 'conflicting replay')
    run.set(row.seq,row)
  }

  const heads = [...sources.values()].sort((a,b) => compare(a.owner,b.owner))
  const accepted:Version[] = []
  const replay:Head[] = []
  const missing:Missing[] = []
  for (const h of heads) {
    const {owner,gen} = h
    const old = reset.has(owner) ? undefined : previous.get(owner)
    const cut = BigInt(old?.seq ?? 0)
    let position = cut
    let digest = old?.digest ?? ZERO
    let epoch = old?.epoch ?? -1
    let obj = old?.obj
    const run = [...(rows.get(owner)?.values() ?? [])].sort((a,b) => BigInt(a.seq) < BigInt(b.seq) ? -1 : 1)
    // Each contiguous replay is authenticated by its last digest and
    // the verified prev links. A complete rescan therefore only needs the
    // pinned terminal digest, even after thousands of publications.
    let retry:Version | undefined
    for (const row of run) {
      const seq = BigInt(row.seq)
      if (seq <= cut) {
        if (retry) {
          if (BigInt(retry.seq) + 1n === seq) check(retry.digest === row.prev, 'conflicting replay chain')
          else replay.push(retry)
        }
        retry = row
        continue
      }
      if (seq !== position + 1n) missing.push({owner,gen,first:String(position+1n),last:String(seq-1n)})
      else check(row.prev === digest, 'source digest chain mismatch')
      check(row.epoch > epoch || (row.epoch === epoch && row.obj === obj), 'unfenced owner change')
      position = seq
      digest = row.digest
      epoch = row.epoch
      obj = row.obj
      accepted.push(row)
    }
    if (retry) replay.push(retry)
    if (position !== BigInt(h.seq)) missing.push({owner,gen,first:String(position+1n),last:h.seq})
    else check(digest === h.digest, 'source head digest mismatch')
  }
  if (missing.length) throw new GapError(missing)
  if (prior && replay.length) await covered(files,prior,replay)
  return {heads,accepted,reset}
}
