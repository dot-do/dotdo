import { canonical, routeKey, scopeKey, sha256, validateHead, verifyVersion,
  type Delta, type Head, type Receipt, type Scope, type Version } from 'digital-objects/durable-contract'
import type { connect, Input } from './client.ts'
import { identity, writer, type Space } from './definition.ts'
import type { Doc, Edge, Pin } from './projection/model.ts'

type Client = ReturnType<typeof connect>
type Key = { type: string, id: string }
export type Resolution = Key & { take: 'source' | 'target' }
export type Conflict = Key & { base: string, source: string, target: string }

interface Selection {
  kind: 'fork' | 'merge' | 'undo'
  source: Pin
  target: Space
  expected: Pin
  ancestry?: { base: Pin, fork: Pin }
  resolutions: Resolution[]
}

/** Persist this private, JSON-serializable plan before applying it. It contains
 * pins and decisions only. Every execution reopens authorized immutable cuts. */
export interface BranchPlan extends Selection {
  version: 1
  id: string
  changes: number
  conflicts: Conflict[]
}
export interface Applied {
  plan: BranchPlan
  pin: Pin
  receipts: Receipt[]
}

/** These receipts are a lower bound. A dropped reply can hide a committed
 * change. On head conflict, sync, compare and plan a new three-way merge.
 * Never blindly undo work that another writer may have changed. */
export class BranchInterrupted extends Error {
  readonly planId: string
  readonly confirmed: Receipt[]
  constructor(planId: string, confirmed: Receipt[], cause: unknown) {
    super('branch_interrupted: ' + (cause instanceof Error ? cause.message : 'unknown'), {cause})
    this.planId = planId
    this.confirmed = confirmed
  }
}

function check(value: unknown, message: string): asserts value {
  if (!value) throw Error(message)
}
const equal = (a: unknown, b: unknown) => canonical(a) === canonical(b)
const key = ({ type, id }: Key) => JSON.stringify([type, id])
const linkKey = ({ verb, ref }: Delta) => JSON.stringify([verb, ref])
const sameScope = (a: Scope, b: Scope) => scopeKey(a) === scopeKey(b)
const related = (a: Scope, b: Scope) => a.ns === b.ns && a.env === b.env && a.tenant === b.tenant

type RecordState = { doc: Doc, links: Map<string,Delta>, reserved:boolean, hiddenClaim:boolean }
type Snapshot = Map<string, RecordState>

// Tombstones and absence both hide a document. Retain the original position
// separately so recreating a deleted document still checks its last revision.
function state(row?: RecordState) {
  if (!row || row.doc.deleted) return null
  return [row.doc.data, row.doc.content, [...row.links.keys()].sort()]
}

async function snapshot(client: Client, pin: Pin, ancestor?: Pin): Promise<Snapshot> {
  const options = { asOf: [pin.commit], atLeast: ancestor?.heads }
  const [docs, edges] = await Promise.all([
    client.query([pin.scope], {kind:'where', where:{}, includeDeleted:true}, options),
    client.query([pin.scope], {kind:'outgoing',includeDeleted:true}, options)
  ])
  check(equal(docs.pins, [pin]) && equal(edges.pins, [pin]), 'invalid_branch_pin')
  const result: Snapshot = new Map()
  for (const doc of docs.rows as Doc[]) {
    check(!result.has(key(doc)), 'duplicate_branch_record')
    result.set(key(doc), { doc, links:new Map(), reserved:false, hiddenClaim:false })
  }
  for (const edge of edges.rows as Edge[]) {
    const entry = result.get(key(edge))
    check(entry && entry.doc.owner===edge.owner,'invalid_branch_edge')
    if (edge.verb==='reservedBy') {
      entry.reserved=true
      if (edge.deleted) entry.hiddenClaim=true
    }
    if (edge.deleted) continue
    check(!entry.doc.deleted && !entry.links.has(linkKey(edge)),
      'invalid_branch_edge')
    entry.links.set(linkKey(edge), {verb:edge.verb, ref:edge.ref, deleted:0})
  }
  return result
}

function patch(record: Key, before?: RecordState, next?: RecordState) {
  const expected = before?.doc.seq ?? '0'
  if (!next || next.doc.deleted) return { ...record, expected, deleted:1 as const }
  const rels: Delta[] = []
  for (const [id,link] of before?.links ?? []) if (!next.links.has(id)) rels.push({...link, deleted:1})
  for (const [id,link] of next.links) if (!before?.links.has(id)) rels.push(link)
  rels.sort((a,b) => linkKey(a) < linkKey(b) ? -1 : 1)
  return { ...record, expected, data:next.doc.data, content:next.doc.content, rels }
}

function compile(selection: Selection, source: Snapshot, target: Snapshot, base: Snapshot) {
  const conflicts: Conflict[] = []
  const patches = []
  const choices = new Map(selection.resolutions.map(r => [key(r),r.take]))
  check(choices.size === selection.resolutions.length, 'duplicate_resolution')
  for (const id of [...new Set([...source.keys(), ...target.keys(), ...base.keys()])].sort()) {
    const incoming = source.get(id), current = target.get(id), original = base.get(id)
    const {type, id:localId} = (incoming ?? current ?? original)!.doc
    const record = {type, id:localId}
    const left = state(incoming), right = state(current), previous = state(original)
    // A snapshot can transfer a visible reservedBy link, but a removed
    // link still claims the order in SQLite. Never synthesize or refund
    // irreversible sales via an ordinary branch patch.
    if (selection.kind==='fork') check(!incoming?.hiddenClaim,'reservation_claim_requires_history')
    if (equal(left, right)) continue
    if (selection.kind === 'merge') {
      if (equal(left, previous)) continue
      if (!equal(right, previous)) {
        if (!choices.has(id)) {
          conflicts.push({...record, base:sha256(canonical(previous)),
            source:sha256(canonical(left)), target:sha256(canonical(right))})
          continue
        }
        const choice = choices.get(id)
        check(choice === 'source' || choice === 'target', 'invalid_resolution')
        choices.delete(id)
        if (choice === 'target') continue
      }
    }
    if (selection.kind!=='fork') {
      check(!incoming?.reserved && !original?.reserved && !current?.reserved,'reservation_requires_reconciliation')
    }
    const owner = writer(selection.target,record.type,record.id)
    check(owner && (!current || current.doc.owner === owner), 'wrong_branch_owner')
    patches.push({owner, change:patch(record,current,incoming)})
  }
  check(!choices.size, 'extraneous_resolution')
  return { conflicts, patches }
}

async function prepare(client: Client, input: Selection) {
  // Take a copy before any await. Mutating a caller's array cannot change decisions mid-plan.
  const {kind, source, target, expected, ancestry, resolutions} = structuredClone(input)
  const selection: Selection = {kind, source, target, expected, resolutions, ...(ancestry && {ancestry})}
  check(related(source.scope,target) && sameScope(target,expected.scope), 'wrong_branch_scope')
  check(equal([...target.owners].sort(), expected.heads.map(h => h.owner).sort()), 'wrong_branch_roster')
  if (kind === 'undo') check(sameScope(source.scope,target), 'wrong_undo_scope')
  else check(!sameScope(source.scope,target), 'same_branch')
  if (kind === 'fork') check(expected.heads.every(h => h.seq === '0'), 'branch_not_empty')
  if (kind === 'merge') {
    check(ancestry && sameScope(ancestry.fork.scope,source.scope) && sameScope(ancestry.base.scope,target),
      'wrong_branch_lineage')
  } else check((kind === 'fork' || kind === 'undo') && !ancestry, 'invalid_branch_plan')
  const current = await snapshot(client,expected,ancestry?.base)
  const incoming = await snapshot(client,source,ancestry?.fork)
  const base = ancestry ? await snapshot(client,ancestry.base) : new Map()
  if (ancestry) {
    const initial = await snapshot(client,ancestry.fork)
    for (const id of new Set([...base.keys(), ...initial.keys()])) {
      check(equal(state(initial.get(id)), state(base.get(id))), 'fork_differs_from_base')
    }
  }
  const {conflicts,patches} = compile(selection,incoming,current,base)
  const body = {...selection, version:1 as const, changes:patches.length, conflicts}
  const plan: BranchPlan = {...body, id:sha256(canonical([body,patches]))}
  return {plan, patches}
}

export async function planFork(client: Client, source: Pin, target: Space) {
  check(related(source.scope,target) && !sameScope(source.scope,target), 'wrong_branch_scope')
  const expected = await client.sync(target)
  return (await prepare(client,{kind:'fork', source, target, expected, resolutions:[]})).plan
}

export async function planMerge(client: Client, fork: Applied, source: Pin, target: Space,
  expected: Pin, resolutions: Resolution[] = []) {
  check(fork.plan.kind === 'fork', 'expected_fork')
  await verifyApplied(client, fork)
  return (await prepare(client,{kind:'merge', source, target, expected, resolutions,
    ancestry:{base:fork.plan.source, fork:fork.pin}})).plan
}

async function verifyApplied(client: Client, {plan, pin, receipts}: Applied) {
  check(sameScope(pin.scope,plan.target) && plan.changes === receipts.length, 'invalid_branch_result')
  const original = await prepare(client, plan)
  check(equal(plan,original.plan) && !plan.conflicts.length, 'invalid_branch_result')
  const heads = new Map(plan.expected.heads.map(h => [h.owner,h]))
  const pages = new Map<string,Version[]>()
  const remaining = new Map<string,number>()
  for (const {owner} of original.patches) remaining.set(owner,(remaining.get(owner) ?? 0)+1)
  for (const [i,{owner,change}] of original.patches.entries()) {
    const before = heads.get(owner)!
    const next = nextHead(before, receipts[i], action(plan,i))
    let page = pages.get(owner)
    if (!page?.length) {
      const count = Math.min(100,remaining.get(owner)!)
      page = await client.owner(pin.scope,owner).history(before.seq,count)
      check(page.length>0 && page.length<=count, 'incomplete_branch_history')
      pages.set(owner,page)
      remaining.set(owner,remaining.get(owner)!-page.length)
    }
    // Verify the actual action recorded by the owner. Receipt fields alone
    // cannot distinguish an earlier unrelated write producing identical data.
    const row = page.shift()!
    verifyVersion(row)
    const cmd = command(plan,i,change,before)
    const intent = {...cmd,actor:row.actor}
    const digest = receipts[i].inputHash
    // The first owner schema also included the original session.
    check(digest === sha256(canonical(intent)) ||
      digest === sha256(canonical({...intent,session:row.session})), 'invalid_branch_history')
    check(row.prev === before.digest && row.digest === next.digest && row.act === cmd.act &&
      row.event === cmd.event && row.step === cmd.step && row.type === cmd.type && row.id === cmd.id &&
      row.deleted === (cmd.deleted ?? 0) && row.data === (cmd.data ?? '') && row.content === (cmd.content ?? '') &&
      (row.deleted || equal(row.rels,cmd.rels)), 'invalid_branch_history')
    heads.set(owner,next)
  }
  verifyHeads(heads, pin.heads)
}

export async function planUndo(client: Client, applied: Applied) {
  const {plan, pin} = applied
  check(plan.kind === 'merge', 'expected_promotion')
  await verifyApplied(client, applied)
  return (await prepare(client,{kind:'undo', source:plan.expected, target:plan.target,
    expected:pin, resolutions:[]})).plan
}

function action(plan: BranchPlan, index: number) {
  return 'branch/' + plan.kind + '/' + plan.id + '/' + index
}

function command(plan: BranchPlan, index: number, change: ReturnType<typeof patch>, before: Head): Input {
  const act = action(plan,index)
  return {...change, event:'branch.'+plan.kind, act, key:act, step:0, expectedHead:before}
}

function nextHead(head: Head, receipt: Receipt, act: string): Head {
  validateHead(receipt)
  check(routeKey(receipt) === routeKey(head) && BigInt(receipt.seq) === BigInt(head.seq)+1n &&
    receipt.act === act && receipt.key === act && receipt.step === 0, 'invalid_branch_receipt')
  return {...head, seq:receipt.seq, digest:receipt.digest}
}

function verifyHeads(heads: Map<string, Head>, actual: Head[]) {
  check(heads.size === actual.length && new Set(actual.map(h => h.owner)).size === heads.size &&
    actual.every(h => heads.has(h.owner) && equal(heads.get(h.owner),h)),
    'branch_head_conflict')
}

/** Each mutation is atomic at its owner. A multi-owner promotion may
 * expose intermediate commits. Retry the exact plan to recover receipts
 * after a lost response. A concurrent edit can require a new merge. */
export async function applyPlan(client: Client, saved: BranchPlan): Promise<Applied> {
  const {plan, patches} = await prepare(client, saved)
  check(equal(plan,saved), 'invalid_branch_plan')
  check(plan.conflicts.length === 0, 'unresolved_branch_conflicts')
  const scope = identity(plan.target)
  const heads = new Map(plan.expected.heads.map(h => [h.owner,h]))
  const progress = new Map<string,number>()
  const observed: Head[] = []
  let completed = 0
  for (const head of heads.values()) {
    const {committed} = await client.owner(scope,head.owner).status()
    const diff = BigInt(committed.seq) - BigInt(head.seq)
    check(routeKey(head) === routeKey(committed) && diff >= 0 && diff <= BigInt(patches.length) &&
      (diff > 0 || head.digest === committed.digest), 'branch_head_conflict')
    observed.push(committed)
    progress.set(head.owner,Number(diff))
    completed += Number(diff)
  }
  // An unrelated write must never make a partially applied plan look resumable.
  // A matching prefix length is only a preflight. Replaying every prior command
  // below must also recover its *identical* receipt before any new mutation.
  check(completed <= patches.length, 'branch_head_conflict')
  for (const {owner} of patches.slice(0,completed)) progress.set(owner,progress.get(owner)!-1)
  check([...progress.values()].every(n => n === 0), 'branch_head_conflict')
  if (!completed) {
    const {pins} = await client.query([scope],{kind:'where',where:{}})
    check(equal(pins,[plan.expected]), 'branch_head_conflict')
  }
  const receipts: Receipt[] = []
  try {
    for (const [i,{owner,change}] of patches.entries()) {
      const before = heads.get(owner)!
      const cmd = command(plan,i,change,before)
      const receipt = await client.owner(scope,owner).mutate(cmd)
      heads.set(owner,nextHead(before,receipt,cmd.act))
      receipts.push(receipt)
      if (i+1 === completed) verifyHeads(heads,observed)
    }
    const pin = await client.sync(scope)
    verifyHeads(heads,pin.heads)
    return {plan,pin,receipts}
  } catch (cause) {
    throw new BranchInterrupted(plan.id,receipts,cause)
  }
}
