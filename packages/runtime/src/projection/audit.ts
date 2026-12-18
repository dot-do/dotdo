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
  validateManifest(file.value,scope)
  return file
}

function validateManifest(value:Manifest, scope:Scope) {
  const {commit,...payload} = value
  check(value.schema===1 && scopeKey(value.scope)===scopeKey(scope) && hash(payload)===commit,
    'unavailable: invalid manifest or scope')
}

export async function prepareCommit(files:Files, prior:{value:Manifest,etag:string}|null) {
  // Archive only a root that was previously visible. Speculative fragments
  // from a lost publication race cannot be addressed via asOf.
  if (prior) {
    const data = JSON.stringify(prior.value)
    await files.immutable(archived(prior.value.commit),data,sha256(data))
  }
  // The returned CAS is bound to exactly the version whose bytes we archived.
  return async (payload:Omit<Manifest,'commit'>)=>{
    const manifest = {...payload,commit:hash(payload)}
    await files.cas('heads/'+root(payload.scope)+'.json',manifest,prior?.etag)
    return manifest
  }
}

export async function commit(files:Files, prior:{value:Manifest,etag:string}|null, payload:Omit<Manifest,'commit'>) {
  return (await prepareCommit(files,prior))(payload)
}

type Interval = {owner:string,gen:number,first:string,digests:string[],
  routes?:[first:string,epoch:number,obj:string][]}
type Start = [owner:string,gen:number,first:string]
type Tree = {proof:string,height:number,starts:Start[]}
type Forest = {schema:2,scope:string,children:Tree[],older:Tree[],legacy:string|null}
type Page = {forest?:Forest,intervals:Interval[]}

// Retain the original array encoding. Older readers index intervals by owner
// and ignore the first (ownerless) entry. The head commits to the entire page.
async function readPage(files:Files, scope:Scope, proof:string):Promise<Page> {
  check(/^[a-f0-9]{64}$/.test(proof),'unavailable: invalid proof reference')
  const file = await files.metadata<(Interval|Forest)[]>(hashes(proof),proof)
  check(file && Array.isArray(file.value) && file.value.length,'unavailable: missing receipt proof')
  const first = file.value[0]
  if ('owner' in first) return {intervals:file.value as Interval[]}
  check(first.schema===2 && first.scope===root(scope),'unavailable: wrong receipt scope')
  return {forest:first,intervals:file.value.slice(1) as Interval[]}
}

// Skew binary random-access list. Each publication makes ONE new immutable
// root. If its two newest predecessors have equal height they become its
// children. Otherwise it is a leaf. The remaining roots are carried forward.
// A subtree's lower bounds let a lookup skip all unrelated publications.
function tree(proof:string, forest:Forest, intervals:Interval[]):Tree {
  const starts = new Map<string,Start>()
  const add = (entry:Start) => {
    const [owner,gen,first] = entry
    const old = starts.get(owner)
    if (!old || gen>old[1] || (gen===old[1] && BigInt(first)<BigInt(old[2]))) starts.set(owner,entry)
  }
  for (const i of intervals) add([i.owner,i.gen,i.first])
  for (const child of forest.children) for (const start of child.starts) add(start)
  return {proof,height:forest.children.length ? forest.children[0].height+1 : 0,starts:[...starts.values()]}
}

export async function writeProof(files:Files, rows:Version[], prior:Manifest|undefined) {
  if (!rows.length) return prior?.proof ?? null
  const scope = identity(rows[0])
  const previous = prior?.proof ? await readPage(files,scope,prior.proof) : undefined
  const roots = previous?.forest
    ? [tree(prior!.proof!,previous.forest,previous.intervals),...previous.forest.older] : []
  const children = roots.length>=2 && roots[0].height===roots[1].height ? roots.splice(0,2) : []
  const forest:Forest = {schema:2,scope:root(scope),children,older:roots,
    legacy:previous?.forest ? previous.forest.legacy : prior?.heads.some(h=>h.seq!=='0') ? prior.commit : null}
  const intervals:Interval[] = []
  for (const {owner,gen,seq,digest,epoch,obj} of rows) {
    let interval = intervals.at(-1)
    if (!interval || interval.owner !== owner) {
      interval = {owner,gen,first:seq,digests:[],routes:[]}
      intervals.push(interval)
    }
    const last = interval.routes!.at(-1)
    if (!last || last[1]!==epoch || last[2]!==obj) interval.routes!.push([seq,epoch,obj])
    interval.digests.push(digest)
  }
  const text = JSON.stringify([forest,...intervals])
  const proof = sha256(text)
  await files.immutable(hashes(proof),text,proof)
  return proof
}

// Walk only one logarithmic path per historical position. Multiple positions
// in the same subtree share the fetched page. Missing or changed bytes fail
// closed even when some other, uncommitted tree contains the requested digest.
async function lookup(files:Files, scope:Scope, page:Page, required:Head[], top=true):Promise<Head[]> {
  const byOwner = new Map(page.intervals.map(i=>[i.owner,i]))
  const forest = page.forest
  const roots = forest ? top ? [...forest.children,...forest.older] : forest.children : []
  const groups = new Map<Tree,Head[]>()
  const legacy:Head[] = []
  for (const r of required) {
    const seq = BigInt(r.seq)
    const interval = byOwner.get(r.owner)
    if (interval && interval.gen===r.gen && seq>=BigInt(interval.first)) {
      const index = Number(seq-BigInt(interval.first))
      check(interval.digests[index]===r.digest,'unavailable: conflicting historical digest')
      if (forest) {
        const route = interval.routes?.findLast(([first])=>BigInt(first)<=seq)
        check(route && route[1]===r.epoch && route[2]===r.obj,'unavailable: conflicting historical route')
      }
      continue
    }
    const branch = roots.find(t=>t.starts.some(([owner,gen,first]) =>
      owner===r.owner && gen===r.gen && BigInt(first)<=seq))
    if (!branch) {
      check(top,'unavailable: missing receipt history')
      legacy.push(r)
      continue
    }
    const group = groups.get(branch) ?? []
    group.push(r)
    groups.set(branch,group)
  }
  for (const [branch,group] of groups) {
    const child = await readPage(files,scope,branch.proof)
    check(child.forest,'unavailable: invalid receipt subtree')
    await lookup(files,scope,child,group,false)
  }
  return legacy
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
    return r.seq !== '0' && (r.seq !== h.seq || r.epoch !== h.epoch)
  })
  while (pending.length) {
    let parent = manifest.parent
    if (manifest.proof) {
      const page = await readPage(files,manifest.scope,manifest.proof)
      pending = await lookup(files,manifest.scope,page,pending)
      if (page.forest) parent = page.forest.legacy
    }
    // Pre-upgrade intervals have no subtree pointers. Only such positions
    // require the immutable legacy chain; do not reread the mutable head.
    if (pending.length) {
      check(parent,'unavailable: missing receipt history')
      const file = await files.metadata<Manifest>(archived(parent))
      check(file && file.value.commit===parent,'unavailable: missing parent manifest')
      validateManifest(file.value,manifest.scope)
      manifest = file.value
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
