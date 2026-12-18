import {createHash} from 'node:crypto'
import {canonical,routeKey,sha256,type Head,type Scope} from 'digital-objects/durable-contract'
import {Projection,type Bucket,type Query} from './projection/index.ts'
import {covered,root} from './projection/audit.ts'
import {Files} from './projection/files.ts'
import {check,compare,type Manifest} from './projection/model.ts'

// Share one normal Files budget across both pins, their receipt proof and
// every probe. A refused preflight must never publish or repair a fragment.
export function restoreReader(index:R2Bucket):Bucket {
  const budget=new Files(index)
  type Range=Parameters<Bucket['get']>[1]
  function get(name:string):Promise<R2ObjectBody|null>
  function get(name:string,options:Range):Promise<R2Object|null>
  async function get(name:string,options?:Range) {
    if (options) {
      budget.charge(options.range.length)
      return index.get(name,options)
    }
    check(budget.stats.reads<900,'unavailable: read budget exceeded')
    const file=await index.get(name)
    budget.charge(file?.size??0)
    return file
  }
  return {get,async put():Promise<never> { throw Error('read_only_restore') }}
}

// Queries sort by logical keys. Stream one winner at a time so repeated links
// do not keep a second serialized copy of an entire graph live. Physical
// coordinates change on replay, but both edge directions at a pin must agree
// on every field, including tombstones and coordinates of surviving owners.
export async function logical(bucket:Bucket,space:Scope,commit:string,owner:string) {
  const projection=new Projection(bucket)
  const probes:Query[]=[
    {kind:'where',where:{},includeDeleted:true},
    {kind:'outgoing',includeDeleted:true},
    {kind:'incoming',includeDeleted:true},
  ]
  const hash=createHash('sha256')
  const counts=[]
  let outgoing:string|undefined
  for (const query of probes) {
    const {rows}=await projection.query([space],query,{asOf:[commit]})
    const edges=createHash('sha256')
    let replaced=0
    hash.update(query.kind+'\n')
    for (const row of rows) {
      if ('verb' in row) edges.update(canonical(row)+'\n')
      if (row.owner!==owner) continue
      replaced++
      hash.update(canonical('data' in row
        ? [row.type,row.id,row.deleted,row.data,row.content,row.h]
        : [row.type,row.id,row.deleted,row.verb,row.ref])+'\n')
    }
    if (query.kind==='outgoing') outgoing=edges.digest('hex')
    if (query.kind==='incoming') check(outgoing===edges.digest('hex'),'restore_edge_mismatch')
    counts.push({kept:rows.length-replaced,replaced})
  }
  return {digest:hash.digest('hex'),counts}
}

export async function checkRestoreProjection(bucket:Bucket,current:Manifest,heads:Head[],source:Head,commit:string) {
  const files=new Files(bucket)
  const space=current.scope
  const sorted=[...heads].sort((a,b)=>compare(a.owner,b.owner))
  check(canonical(sorted)===canonical(current.heads),'unavailable: stale projection')
  const active=sorted.find(h=>h.owner===source.owner)
  check(active,'invalid_recovery_cut')

  // A compacting publication extends the current receipt root, even if the
  // selected cut predates that root. covered() normally skips exact heads.
  check(current.proof || sorted.every(h=>h.seq==='0'),'unavailable: missing receipt proof')
  if (routeKey(source)===routeKey(active) && source.seq!=='0' && source.seq!==active.seq) {
    await covered(files,current,[source])
  } else if (current.proof) {
    check(/^[a-f0-9]{64}$/.test(current.proof),'unavailable: invalid proof reference')
    const page=await files.metadata<unknown[]>('audit/'+current.proof+'.json',current.proof)
    check(page && Array.isArray(page.value) && page.value.length,'unavailable: missing receipt proof')
    const first=page.value[0]
    check(first && typeof first==='object' && ('owner' in first ||
      ('schema' in first && first.schema===2 && 'scope' in first && first.scope===root(space))),
      'unavailable: wrong receipt scope')
  }
  // A previously interrupted CAS can already have archived this head. A
  // collision with different bytes would make prepareCommit fail after fence.
  await files.metadata('commits/'+current.commit+'.json',sha256(JSON.stringify(current)))
  const live=await logical(bucket,space,current.commit,source.owner)
  if (commit!==current.commit) {
    const selected=await logical(bucket,space,commit,source.owner)
    for (const [i,{kept}] of live.counts.entries())
      check(kept+selected.counts[i].replaced<=32768,'restore_budget')
  }
}
