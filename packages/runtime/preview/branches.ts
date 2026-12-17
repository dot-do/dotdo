import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import {routeKey, type Delta, type Head, type Receipt, type Route, type Version} from 'digital-objects/durable-contract'
import {applyPlan, BranchInterrupted, planFork, planMerge, planUndo} from '../src/branches.ts'
import type {connect, Input, RestoreRequest} from '../src/client.ts'
import {identity, writer, type Space} from '../src/definition.ts'
import type {Pin, Query} from '../src/projection/model.ts'
import {openFileAudit} from '../test/oracle/archive.ts'
import {auditHistory, wireText, type Model} from '../test/oracle/history.ts'
import {verifyShadow} from '../test/oracle/shadow.ts'

type Client = ReturnType<typeof connect>
type Spaces = [Space,Space,Space]
type Journal = (stage:string, details:unknown) => Promise<void>
interface Options {
  rollMs?: number
  reader?: Client
  inbox?: {list():Promise<{key:string}[]>, read(key:string):Promise<Uint8Array>}
}

const type = 'Post'
const dataset = 'https://schema.org.ai/Dataset'
const repo = 'https://github.com/vercel/next.js'
const about = (ref:string, deleted:0|1=0):Delta => ({verb:'about',ref,deleted})
const edit = (id:string, act:string, data:string, rels:Delta[]=[]):Input =>
  ({type,id,act,key:act,step:0,event:'edit',data,rels})
const probes:Query[] = [
  {kind:'point',type,id:'0'}, {kind:'where',type,where:{side:'branch'}},
  {kind:'outgoing',type,id:'0'}, {kind:'incoming',target:dataset},
  {kind:'incoming',target:repo}, {kind:'incoming',target:repo,match:'base'},
  {kind:'incoming',target:'github.com',match:'domain'},
]

export function branchSpaces(template?:Space):Spaces {
  const live:Space = {tenant:'synthetic',env:'preview',owners:['east','west'],order:'vector',
    ...template,ns:'branches.invalid/catalog',branch:'main',variant:'control'}
  return [live,{...live,branch:'review',variant:'B'},{...live,branch:'review',variant:'C'}]
}

// The first sync sweeps the SQLite outbox. Pipelines can acknowledge this
// before any object is readable. Do not re-send normal gaps on every poll.
async function rolled<T>(run:()=>Promise<T>, rollMs:number, pending?:()=>Promise<void>) {
  for (let n=0;;n++) {
    try { return await run() }
    catch (error) {
      if (!(error instanceof Error) || error.message!=='unavailable: missing sink intervals' || n>=3) throw error
      if (n===0) await pending?.()
      await delay(n===0 ? rollMs : Math.ceil(rollMs/4))
    }
  }
}

// Compare independent raw file bytes with every source, including the retired
// writer. The normal single-generation oracle rejects a second generation for
// the same owner, so route each version to exactly one of the two audits.
async function checkInbox(inbox:NonNullable<Options['inbox']>, original:Model, replacement:Model) {
  const first = original.openSinkAudit(), second = replacement.openSinkAudit()
  const files = openFileAudit({...original,openSinkAudit:()=>({
    accept(row:Version) {
      const audit = row.gen===replacement.heads[0].gen ? second : first
      audit.accept(row)
    },
    finish() {
      const a = first.finish(), b = second.finish()
      return {complete:a.complete && b.complete,unique:a.unique+b.unique,
        duplicates:a.duplicates+b.duplicates,missing:[...a.missing,...b.missing]}
    }
  })},'pipeline')
  for (const {key} of await inbox.list()) files.accept(key,await inbox.read(key))
  const proof = files.finish()
  assert(proof.complete,'missing branch sink intervals')
  return proof
}

async function sample(client:Client, head:Head) {
  const telemetry = await client.telemetry(identity(head),head.owner)
  for (const progress of [telemetry.committed,telemetry.delivered,telemetry.audited,telemetry.published]) {
    assert.deepEqual(progress,head)
  }
  assert.equal(telemetry.pending,0)
  assert.equal(telemetry.receipts,Number(head.seq))
  const history = await client.owner(identity(head),head.owner).history()
  auditHistory([head],history)
  return {telemetry,history}
}

// Historical queries are intentionally run after restoring and advancing the
// new generation. Derive the expected rows from the captured physical logs.
type Expected = {id:string, side:string|null, refs:string[]}

async function shadow(client:Client, space:Space, pin:Pin, history:Version[], expected:Expected[], checks:Query[]) {
  assert.deepEqual(pin.scope,identity(space))
  assert.deepEqual(pin.heads.map(h=>h.owner).sort(),[...space.owners].sort())
  for (const head of pin.heads) assert.deepEqual(identity(head),pin.scope)
  const rows = history.filter(row=>pin.heads.some(h=>routeKey(h)===routeKey(row) && BigInt(row.seq)<=BigInt(h.seq)))
  const model = auditHistory(pin.heads,rows)
  // The owner journal itself must contain the requested business changes.
  // An internally consistent no-op promotion must fail the trial.
  assert.deepEqual(model.documents.map(d=>d.id).sort(),expected.map(e=>e.id).sort())
  for (const {id,side,refs} of expected) {
    const doc = model.documents.find(d=>d.id===id)!
    assert.equal(doc.type,type)
    assert.equal(doc.owner,writer(space,type,id))
    assert.equal(doc.deleted,Number(side===null))
    if (side!==null) assert.deepEqual(JSON.parse(doc.data),{side})
    const edges = model.edges.filter(e=>e.id===id && !e.deleted)
    assert(edges.every(e=>e.verb==='about' && e.owner===doc.owner && e.type===type))
    assert.deepEqual(edges.map(e=>e.ref).sort(),[...refs].sort())
  }
  const answer = await verifyShadow(model,[identity(space)],
    q=>client.query([space],q,{asOf:[pin.commit]}),checks)
  assert.deepEqual(answer.commits,[pin.commit])
  return answer
}

/** Re-enter with exactly the journaled request. Only a missed sink roll is
 * retried automatically. A refused fence or changed archive fails the trial. */
export async function resumeRestore(operator:Client, live:Space, request:RestoreRequest, rollMs=60_000) {
  const pin = await rolled(()=>operator.restore(live,request),rollMs,async()=>{
    await assert.rejects(operator.query([live],probes[0]),/restore_in_progress/)
    const old = await operator.query([live],probes[0],{asOf:[request.commit]})
    assert.equal(old.pins[0].commit,request.commit)
  })
  assert.deepEqual(await operator.restore(live,request),pin)
  return pin
}

/** One isolated synthetic preview. Use an operator for all three scopes and
 * an optional reader restricted to main/control. Keep the inbox dedicated to
 * this trial, with scheduled/queue consumers stopped during the fence. */
export async function rehearseBranches(operator:Client, spaces:Spaces, journal:Journal,
  {rollMs=60_000,reader,inbox}:Options={}) {
  const [live,trial,holdout] = spaces
  assert(Number.isSafeInteger(rollMs) && rollMs>=0 && rollMs<=60_000)
  assert.equal(live.owners.length,2)
  assert.equal(new Set(live.owners).size,2)
  assert.deepEqual(spaces,branchSpaces(live))
  const client:Client = {...operator,sync:(scope,options)=>
    rolled(()=>operator.sync(scope,{...options,repair:false}),rollMs)}
  const a = '0'
  const name = writer(live,type,a)
  let b = '1'
  while (writer(live,type,b)===name) b=String(Number(b)+1)
  const owner = (s:Space,id:string)=>client.owner(s,writer(s,type,id))
  const first = (pin:Pin)=>pin.heads.find(h=>h.owner===name)!
  const other = (pin:Pin)=>pin.heads.find(h=>h.owner!==name)!
  for (const space of spaces) {
    const empty = await client.sync(space)
    assert(empty.heads.every(h=>h.seq==='0' && h.gen===1),'expected fresh branch spaces')
  }
  if (reader) {
    await assert.rejects(reader.telemetry(live,name),/forbidden/)
    await assert.rejects(reader.query([live,holdout],probes[3]),/forbidden/)
  }
  for (const id of [a,b]) {
    await owner(live,id).mutate({...edit(id,'seed-'+id,'{"side":"base"}',[about(dataset),about(repo)]),expected:'0'})
  }
  await owner(holdout,a).mutate({...edit(a,'holdout','{"side":"holdout"}',[about(dataset),about(repo+'-old')]),expected:'0'})
  const [base,independent] = await Promise.all([client.sync(live),client.sync(holdout)])
  const plan = await planFork(client,base,trial)
  await journal('fork planned',{plan,independent})
  const [fork] = await Promise.all([
    applyPlan(client,plan),
    owner(live,a).mutate({...edit(a,'live-edit','{"side":"live"}'),expectedHead:first(base)}),
  ])
  assert.equal(fork.receipts.length,2)
  assert.equal((await owner(trial,a).get(type,a))?.data,'{"side":"base"}')
  await owner(trial,a).mutate(edit(a,'branch-edit','{"side":"branch"}',
    [about(dataset,1),about(repo,1),about(repo+'/issues')]))
  await owner(trial,b).mutate({id:b,type,act:'remove',key:'remove',step:0,event:'delete',deleted:1})
  const [source,target] = await Promise.all([client.sync(trial,{reverse:false}),client.sync(live)])
  const conflict = await planMerge(client,fork,source,live,target)
  assert.deepEqual(conflict.conflicts.map(c=>[c.type,c.id]),[[type,a]])
  await assert.rejects(applyPlan(client,conflict),/unresolved_branch_conflicts/)
  const resolved = await planMerge(client,fork,source,live,target,[{type,id:a,take:'source'}])
  assert.equal(resolved.changes,2)
  await journal('merge resolved',{fork,conflict,resolved})

  // Throw only after a real commit. Replay the serialized plan and require
  // the identical receipt when recovering the acknowledged prefix.
  let lost:Receipt|undefined
  const interrupted:Client = {...client,owner(scope,key) {
    const target = client.owner(scope,key)
    return {...target,async mutate(command,generation) {
      lost = await target.mutate(command,generation)
      throw Error('lost_promotion_reply')
    }}
  }}
  await assert.rejects(applyPlan(interrupted,resolved),(e:unknown)=>
    e instanceof BranchInterrupted && e.planId===resolved.id && e.confirmed.length===0 && /lost_promotion_reply/.test(e.message))
  const promoted = await applyPlan(client,JSON.parse(JSON.stringify(resolved)))
  assert.equal(promoted.receipts.length,2)
  assert.deepEqual(promoted.receipts[0],lost)
  assert.equal((await owner(live,a).get(type,a))?.data,'{"side":"branch"}')
  assert.equal((await owner(live,b).get(type,b))?.deleted,1)
  const undo = await planUndo(client,promoted)
  await journal('promotion resumed',{promoted,undo})
  const undone = await applyPlan(client,undo)
  assert.equal(undone.receipts.length,2)
  assert.equal((await owner(live,a).get(type,a))?.data,'{"side":"live"}')
  assert.equal((await owner(live,b).get(type,b))?.deleted,0)
  if (reader) {
    await assert.rejects(reader.query([trial],probes[3],{asOf:[source.commit]}),/forbidden/)
    await assert.rejects(reader.query([live,holdout],probes[3],
      {asOf:[undone.pin.commit,independent.commit]}),/forbidden/)
  }

  const heads = [undone.pin,source,independent].flatMap(pin=>pin.heads)
  const original = []
  for (const head of heads) original.push(await sample(client,head))
  const prior = original.flatMap(s=>s.history)
  const originalModel = auditHistory(heads,prior)
  assert.equal(prior.length,12)
  const expected = first(undone.pin)
  const request = {owner:name,commit:promoted.pin.commit,expected}
  await journal('restore requested',{live,request,undone,original})
  const restored = await resumeRestore(client,live,request,rollMs)
  const replacement = first(restored)
  assert.equal(replacement.gen,expected.gen+1)
  assert.equal(replacement.epoch,expected.epoch+1)
  assert.notEqual(replacement.obj,expected.obj)
  assert.equal(replacement.seq,first(promoted.pin).seq)
  assert.deepEqual(other(restored),other(undone.pin))
  assert.equal((await owner(live,a).get(type,a))?.data,'{"side":"branch"}')
  const command = edit(a,'after-restore','{"side":"recovered"}',[about(repo+'/issues',1),about(dataset)])
  const current = owner(live,a)
  await assert.rejects(current.mutate(command,expected.gen),/stale_generation/)
  const receipt = await current.mutate(command,replacement.gen)
  const retry = await current.mutate(command,replacement.gen)
  assert.deepEqual(retry,receipt)
  assert.equal(retry.gen,replacement.gen)
  const advanced = await client.sync(live)
  assert.equal(first(advanced).digest,receipt.digest)
  assert.deepEqual(other(advanced),other(undone.pin))
  await assert.rejects(client.query([live],probes[0],{atLeast:[expected]}),/required source position not covered/)
  const recovered = await sample(client,first(advanced))
  const history = [...prior,...recovered.history]
  assert.equal(history.length,16)

  const inventory = await client.inventory(live) as {
    route:Route, active:boolean, audited:Head, telemetry:{id:string},
    telemetryHistory:{epoch:number,id:string}[], retired:{audited:Head,archive:string,restoredCommit:string}[]
  }[]
  const record = inventory.find(r=>r.route.owner===name)!
  assert(record.active)
  assert.deepEqual(record.audited,first(advanced))
  assert.equal(record.telemetry.id,recovered.telemetry.id)
  const retired = original.find(s=>routeKey(s.telemetry.committed)===routeKey(expected))!
  assert(record.telemetryHistory.some(s=>s.epoch===expected.epoch && s.id===retired.telemetry.id))
  assert.equal(record.retired.length,1)
  const [archive] = record.retired
  assert.deepEqual(archive.audited,expected)
  assert.equal(archive.restoredCommit,request.commit)
  const bytes = '['+retired.history.map(wireText).join(',')+']'
  assert.equal(archive.archive,createHash('sha256').update(bytes).digest('hex'))
  await journal('generation retry verified',{restored,advanced,recovered,archive,retry})

  const seed = (id:string)=>({id,side:'base',refs:[dataset,repo]})
  const primary = {...seed(a),side:'live'}
  const changed = {id:a,side:'branch',refs:[repo+'/issues']}
  const removed = {id:b,side:null,refs:[]}
  const cuts:[Space,Pin,Expected[],Query[]][] = [
    [live,base,[seed(a),seed(b)],[]],
    [trial,fork.pin,[seed(a),seed(b)],[]],
    [holdout,independent,[{id:a,side:'holdout',refs:[dataset,repo+'-old']}],probes],
    [trial,source,[changed,removed],probes],
    [live,target,[primary,seed(b)],[]],
    [live,promoted.pin,[changed,removed],probes],
    [live,undone.pin,[primary,seed(b)],[]],
    [live,restored,[changed,seed(b)],[]],
    [live,advanced,[{id:a,side:'recovered',refs:[dataset]},seed(b)],probes],
  ]
  const shadows = []
  for (const [space,pin,expected,checks] of cuts) {
    const authorized = reader && space===live ? reader : operator
    shadows.push(await shadow(authorized,space,pin,history,expected,checks))
  }
  const proof = inbox && await checkInbox(inbox,originalModel,auditHistory([first(advanced)],recovered.history))
  const result = {shadows,proof,restored,retry}
  await journal('branch history and pinned graph verified',result)
  return result
}
