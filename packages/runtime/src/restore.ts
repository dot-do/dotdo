import {
  canonical, routeKey, scopeKey, sha256, validateHead, verifyVersion, ZERO,
  type Head, type Route, type Version,
} from 'digital-objects/durable-contract'
import {identity, writer, type Space} from './definition.ts'
import {sync} from './intake.ts'
import {checkRestoreArchive,type Growth} from './restore-archive.ts'
import {checkRestoreProjection,logical,restoreReader} from './restore-projection.ts'
import {Projection, type Pin} from './projection/index.ts'
import {Files} from './projection/files.ts'
import {head,latest,pinOf} from './projection/audit.ts'
import {check} from './projection/model.ts'
import {registry, resolveOwner, type Recovery} from './registry.ts'
import type {Env} from './worker.ts'

export interface RestoreRequest {
  owner: string
  commit: string
  expected: Head
  stopAfter?: 'lost_fence'|'fenced'|'staged'|'published'
}

// A bounded logical restore, one writer at a time. Previous physical DOs
// remain frozen, preserving original receipts and SQL history. A separate,
// immutable full journal includes changes *after* the requested rollback cut.
const maxRows = 1000
const maxBytes = 2 << 20
const archiveName = (hash:string) => 'recovery/' + hash + '.json'

function routeOf(row:Head):Route {
  const {gen,epoch,owner,obj} = row
  return {...identity(row),gen,epoch,owner,obj}
}

function validateJournal(space:Space, rows:Version[], cut:Head) {
  validateHead(cut)
  check(scopeKey(space)===scopeKey(cut) && BigInt(rows.length)===BigInt(cut.seq),'invalid_recovery_cut')
  let digest = ZERO
  for (const [i,row] of rows.entries()) {
    verifyVersion(row)
    check(routeKey(row)===routeKey(cut) && row.seq===String(i+1) && row.prev===digest &&
      writer(space,row.type,row.id)===cut.owner,'invalid_recovery_journal')
    digest = row.digest
  }
  check(digest===cut.digest,'invalid_recovery_digest')
}

async function readArchive(env:Env, space:Space, hash:string, cut:Head) {
  const archive = await new Files(env.INDEX,maxBytes).metadata<Version[]>(archiveName(hash),hash)
  check(archive && Array.isArray(archive.value),'missing_restore_source')
  const rows = archive.value.slice(0,Number(cut.seq))
  validateJournal(space,rows,cut)
  return rows
}

// A strict restore scan shares its file budget with every namespace using
// this sink. Do not expose another tenant's status, identity or document data.
// This verifies quiescence at observation time, not a lock on other scopes.
async function drainedCut(env:Env,space:Space) {
  const control=registry(env)
  await control.checkReadable([space])
  const heads:Head[]=[]
  const shared:Head[]=[]
  try {
    for (const scope of env.DEFINITION.spaces) {
      const local=scopeKey(scope)===scopeKey(space)
      for (const entry of await control.inventory(scope)) {
        if (!('route' in entry)) continue
        check(entry.active,'restore_requires_drain')
        const {route}=entry
        const status=await env.OWNERS.get(env.OWNERS.idFromString(route.obj)).inspect(route)
        check(status.pending===0 && [status.delivered,status.audited,status.published].every(
          h=>canonical(h)===canonical(status.committed)),'restore_requires_drain')
        shared.push(status.committed)
        if (local) heads.push(status.committed)
      }
    }
  } catch {
    await control.checkReadable([space])
    throw Error('restore_requires_drain')
  }
  check(heads.length===space.owners.length,'restore_requires_drain')
  return {heads,signature:sha256(canonical(shared))}
}

async function prepare(env:Env, space:Space, id:string, expected:Head, commit:string) {
  const control = registry(env)
  const reader=restoreReader(env.INDEX)
  const projection = new Projection(reader)
  // An archived source alone is insufficient. Rebuild a lost or regressed
  // projection separately before retiring a healthy writer.
  const live=await latest(new Files(reader),space)
  check(live,'unavailable: unpublished scope')
  const tip=pinOf(live.value)
  const pin=tip.commit===commit ? tip : await projection.pin(space,commit)
  const source = pin.heads.find(h=>h.owner===expected.owner)
  check(source && source.gen<=expected.gen,'invalid_recovery_cut')
  // Verify an existing route before resolveOwner could allocate one.
  await control.writable(expected)
  check(Object.values(await control.readOverrides(space)).every(pin=>pin===null),'rollback_active')
  const {route,stub} = await resolveOwner(env,space,expected.owner)
  check(routeKey(route)===routeKey(expected),'fenced')
  const status = await stub.inspect(route)
  for (const progress of [status.committed,status.audited,status.published]) {
    check(canonical(progress)===canonical(expected),'unaudited_head')
  }
  check(BigInt(expected.seq)<=BigInt(maxRows) && BigInt(source.seq)<=BigInt(maxRows),'restore_budget')
  const rows = await stub.history(route,'0',maxRows)
  check(BigInt(rows.length)>=BigInt(expected.seq),'restore_budget')
  validateJournal(space,rows,expected)
  const bytes = canonical(rows)
  check(new TextEncoder().encode(bytes).length<=maxBytes,'restore_budget')
  const archive = sha256(bytes)
  const same=routeKey(source)===routeKey(expected)
  const replay = same ? archive : await control.archived(source)
  const selected=same ? rows.slice(0,Number(source.seq)) : await readArchive(env,space,replay,source)
  if (same) validateJournal(space,selected,source)
  preserveOrders(rows,selected)
  const growth=replacementBudget(selected,id,expected)
  // A legacy owner may have repaired an invalid intermediate version
  // before this cut. Replay imports every version, so check the full prefix
  // before a durable intent can block writes or fence a healthy source.
  await stub.assertClaimReplay(route,selected)
  // A route change drops the checkpoint for all owners. Verify the exact
  // shared cold scan and reserve room for replacement delivery before fencing.
  check(env.ARCHIVE ? env.DEFINITION.transport!=='sealed' : env.STREAM,'restore_archive_unavailable')
  const cut=await drainedCut(env,space)
  await checkRestoreProjection(reader,live.value,cut.heads,source,commit)
  await control.verifyRead([tip],false,'where')
  await checkRestoreArchive(env,cut.heads,growth,{expected,verified:rows})
  check((await drainedCut(env,space)).signature===cut.signature,'restore_requires_drain')
  check((await projection.pin(space)).commit===tip.commit,'unavailable: stale projection')
  // Only now persist and independently reread the entire retiring journal,
  // including any discarded suffix, before installing the recovery intent.
  await new Files(env.INDEX,maxBytes).immutable(archiveName(archive),bytes,archive)
  await readArchive(env,space,archive,expected)
  return control.beginRecovery(space,{id,commit,expected,source,archive,replay})
}

const business = (row:Version) => canonical([row.type,row.id,row.deleted,row.data,row.content,row.h,row.rels])

// The reserved order set outlives removed links and deleted records.
// A historical read may predate a sale. A writable replacement must
// reproduce that sale and its counters, even across prior generations.
function preserveOrders(active:Version[],selected:Version[]) {
  // Compare the ordered streams directly. Repeating raw data for every
  // addition can turn one bounded journal entry into a >512 MiB string.
  function* orders(rows:Version[]) {
    for (const row of rows) {
      let record:string|undefined
      for (const link of row.rels) {
        if (link.verb!=='reservedBy' || link.deleted) continue
        record??=sha256(canonical([row.type,row.id,row.data]))
        yield {record,ref:link.ref}
      }
    }
  }
  const expected=orders(active)
  for (const claim of orders(selected)) {
    const item=expected.next()
    check(!item.done && item.value.record===claim.record && item.value.ref===claim.ref,
      'reservation_requires_reconciliation')
  }
  check(expected.next().done,'reservation_requires_reconciliation')
}

// Generated actor, session and action fields can be larger than the originals.
// Require a replacement that still fits a complete subsequent recovery. SHA
// fields keep their encoded width. Budget a full safe integer for the clock.
function replacementBudget(rows:Version[],id:string,expected:Head):Growth {
  const encoder=new TextEncoder()
  let size=2,raw=0,wrapped=0
  for (const row of rows) {
    const staged={...row,gen:expected.gen+1,epoch:expected.epoch+1,obj:expected.obj,
      ts:Number.MAX_SAFE_INTEGER,actor:'system:restore',session:id,step:0,
      act:'restore/'+id+'/'+row.seq,event:'restore',source:'digital-objects'}
    const payload=JSON.stringify(staged)
    const bytes=encoder.encode(payload).byteLength
    size+=bytes+Number(row.seq!=='1')
    check(size<=maxBytes,'restore_budget')
    raw+=bytes+1
    wrapped+=encoder.encode(JSON.stringify({payload})).byteLength+3 // brackets and newline
  }
  return {rows:rows.length,raw,wrapped}
}

// Previously fenced jobs can have a synthetic journal straddling a new
// 2 MiB RPC page. Read its exact committed prefix and resume at the next
// sequence. Preserve the row count and an explicit memory bound on resume.
async function stagedRows(stub:DurableObjectStub<import('./worker.ts').Owner>,route:Route) {
  const end=await stub.head(route)
  const target=Number(end.seq)
  check(Number.isSafeInteger(target) && target<=maxRows,'restore_budget')
  const rows:Version[]=[]
  let bytes=0
  while (rows.length<target) {
    const page=await stub.history(route,String(rows.length),target-rows.length)
    check(page.length>0,'invalid_restore_prefix')
    bytes+=new TextEncoder().encode(JSON.stringify(page)).byteLength
    check(bytes<=maxBytes*2,'restore_budget')
    rows.push(...page)
  }
  check(canonical(rows.length ? head(rows.at(-1)!) : {...route,seq:'0',digest:ZERO})===canonical(end),
    'invalid_restore_prefix')
  return rows
}

async function stage(env:Env, space:Space, job:Recovery) {
  const route = job.newRoute
  const stub = env.OWNERS.get(env.OWNERS.idFromString(route.obj),{locationHint:space.placement})
  const original = await readArchive(env,space,job.replay,job.source)
  const prefix = await stagedRows(stub,route)
  check(prefix.length<=original.length,'invalid_restore_prefix')
  let before:Head = {...route,seq:'0',digest:ZERO}
  for (const [i,row] of original.entries()) {
    const key = 'restore/'+job.id+'/'+row.seq
    if (prefix[i]) {
      const done = prefix[i]
      verifyVersion(done)
      check(done.act===key && done.prev===before.digest && done.seq===row.seq &&
        business(done)===business(row),'invalid_restore_prefix')
      before = head(done)
      continue
    }
    const receipt = await stub.mutate(route,{
      key,act:key,step:0,actor:'system:restore',session:job.id,event:'restore',
      type:row.type,id:row.id,deleted:row.deleted,rels:row.rels,expectedHead:before,
      ...(!row.deleted && {data:row.data,content:row.content}),
    })
    before = head(receipt)
  }
  const staged = await stagedRows(stub,route)
  const committed = await stub.head(route)
  validateJournal(space,staged,committed)
  check(canonical(before)===canonical(committed) && staged.length===original.length &&
    staged.every((row,i)=>business(row)===business(original[i])),'invalid_restore_base')
  return registry(env).staged(job.id,committed)
}

/** Re-submit the same request after any interruption. A durable external
 * intent precedes the physical fence. After a successful fence only a fully
 * audited replacement can reopen the scope. No automatic route rollback. */
export async function restore(env:Env,space:Space,input:RestoreRequest):Promise<Pin> {
  check(input && space.owners.includes(input.owner) && typeof input.commit==='string' &&
    /^[a-f0-9]{64}$/.test(input.commit),'invalid_restore')
  if (input.stopAfter!==undefined && env.FAULT_TEST!=='local') throw Error('forbidden')
  validateHead(input.expected)
  const expected = head(input.expected)
  check(scopeKey(expected)===scopeKey(space) && expected.owner===input.owner,'invalid_recovery_cut')
  const control = registry(env)
  const id = sha256(canonical([expected,input.commit]))
  let job = await control.recovery(id) ?? await prepare(env,space,id,expected,input.commit)
  if (job.phase==='active') {
    await control.verify(job.newRoute)
    return job.result!
  }
  if (job.phase==='prepared') {
    const old = routeOf(expected)
    const stub = env.OWNERS.get(env.OWNERS.idFromString(old.obj))
    let fenced:Head
    try {
      fenced = await stub.fence(old,expected)
    } catch (error) {
      // A timeout is ambiguous. Leave the intent in force and retry it.
      if (error instanceof Error && error.message==='invalid_head') await control.refuseFence(id)
      throw error
    }
    if (input.stopAfter==='lost_fence') throw Error('injected_lost_fence')
    job = await control.rotate(id,fenced)
  }
  if (job.phase==='fenced') {
    if (input.stopAfter==='fenced') throw Error('injected_fenced')
    job = await stage(env,space,job)
  }
  if (job.phase==='staged') {
    if (input.stopAfter==='staged') throw Error('injected_staged')
    const pin = await sync(env,space,{compact:true},true,id)
    job = await control.published(id,pin)
  }
  if (input.stopAfter==='published') throw Error('injected_published')
  check(job.result && job.staged,'restore_incomplete')
  const before = await logical(env.INDEX,space,job.commit,job.expected.owner)
  const after = await logical(env.INDEX,space,job.result.commit,job.expected.owner)
  check(before.digest===after.digest,'invalid_restore_base')
  // Staging may have finished on an earlier attempt. Revalidate the complete
  // forensic history (including the discarded suffix) and the replay source
  // before reopening, even when restoring from a previous generation.
  const archived = await readArchive(env,space,job.archive,job.expected)
  const selected=job.archive===job.replay ? archived.slice(0,Number(job.source.seq)) :
    await readArchive(env,space,job.replay,job.source)
  validateJournal(space,selected,job.source)
  preserveOrders(archived,selected)
  return control.activate(id)
}
