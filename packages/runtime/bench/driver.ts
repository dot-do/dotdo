import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { gunzipSync } from 'node:zlib'
import type { Receipt, Version } from 'digital-objects/durable-contract'
import type { connect, Input } from '../src/client.ts'
import { identity, writer, type Space } from '../src/definition.ts'
import type { Answer, Pin, Query } from '../src/projection/model.ts'
import { auditHistory, scopeKey, wireText, type Model } from '../test/oracle/history.ts'
import { openFileAudit } from '../test/oracle/archive.ts'
import { verifyShadow } from '../test/oracle/shadow.ts'

type Client = ReturnType<typeof connect>
type SinkFile = {key:string, bytes:Uint8Array}
export interface Trial {
  id:string
  client: Client
  space: Space
  rate:number
  seconds:number
  archive:()=>Promise<SinkFile[]>
  readSegment?:(sha:string)=>Promise<Uint8Array>
  sync?:(options:{compact:boolean,reverse:boolean},phase:'warmup'|'poll'|'drain')=>Promise<Pin>
  format?:'local'|'pipeline'
  readSession?:boolean
  intervalMs?:number
  projectors?:1|4|16
  maxOffered?:number
}

const hot = 'https://schema.org.ai/Dataset'
const repo = 'https://github.com/vercel/next.js'
const digest = (bytes:string|Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const now = () => Date.now()

/** Limits for short admission screens only. The scorer requires separate
 * sustained, independently metered pairs and an observed failing higher rate. */
export function workload({space,format='local',projectors=1,intervalMs=250}: Trial) {
  return {
    version:1, format, owners:space.owners.length, order:space.order, projectors, intervalMs,
    slots:Math.max(4,2*space.owners.length), phases:['create','update','unlink','relink','delete'],
    payload:'384 ASCII bytes, alternating integer/string tier',hot,repo,
    grants:'one private namespace and an explicit unauthorized control',
    schedule:'open loop, balanced owner slots, same-key writes chained',
    retryEvery:10, compactEvery:4, deferredReverseEvery:3,
    warmup:'empty sync, roster and access check', drain:'final compact sync, archive and full shadow',
    endpoint:'last response of six pinned reads, independently checked against journal',
    reads:['all docs','all outgoing','all incoming','hot incoming','typed equality','point'],
    p99BudgetMs:format === 'local' ? 2500 : 45000,
    pendingBudgetMs:format === 'local' ? 5000 : 90000,
    maxInflight:256, maxCuts:512, maxArchiveBytes:64<<20, maxSchedulingLagMs:250
  }
}

function distribution(values:number[]) {
  const sorted = [...values].sort((a,b)=>a-b)
  const rank = (p:number):number|null=>sorted[Math.ceil(p*sorted.length)-1] ?? null
  return {n:values.length,p50:rank(.5),p95:rank(.95),p99:rank(.99),max:rank(1)}
}

function keys(space:Space, slots:number) {
  const result:string[]=[]
  for (let n=0; result.length<slots && n<1_000_000; n++) {
    const id='post-'+String(n).padStart(6,'0')
    if (writer(space,'Post',id)===space.owners[result.length%space.owners.length]) result.push(id)
  }
  assert.equal(result.length,slots,'could not balance writer distribution')
  return result
}

function command(index:number, ids:string[]): Input {
  const phase=Math.floor(index/ids.length)%5
  const id=ids[index%ids.length]
  const act='bench-'+String(index).padStart(6,'0')
  const base={type:'Post',act,key:act,step:0,id}
  if (phase===4) return {...base,deleted:1,event:'delete'}
  const link={verb:'about',ref:hot,deleted:0 as const}
  return {...base,event:phase===0?'create':'update',
    data:JSON.stringify({tier:index%2 ? '1':1,revision:index}),content:digest(act).repeat(6),
    rels:phase===0?[link,{...link,ref:repo}]:phase===2?[{...link,deleted:1}]:phase===3?[link]:[]}
}

// Hash flat public result rows without relying on the runtime's ordering,
// projection, canonicalizer or field subset. Repetition affects the hash.
function evidence(rows:Answer['rows']) {
  return digest(JSON.stringify(rows.map(row=>JSON.stringify(row,Object.keys(row).sort())).sort()))
}
function expected(model:Pick<Model,'documents'|'edges'>, id:string) {
  return [
    model.documents, model.edges, model.edges,
    model.edges.filter(e=>e.ref===hot && !e.deleted),
    model.documents.filter(d=>!d.deleted && JSON.parse(d.data).tier===1),
    model.documents.filter(d=>d.id===id && !d.deleted),
  ].map(evidence)
}
function probes(id:string): Query[] {
  return [
    {kind:'where',where:{},includeDeleted:true}, {kind:'outgoing',includeDeleted:true},
    {kind:'incoming',includeDeleted:true}, {kind:'incoming',target:hot},
    {kind:'where',where:{tier:1}}, {kind:'point',id},
  ]
}
type Sample = {index:number, scheduled:number, submitted:number, dispatched?:number, received?:number,
  receipt?:Receipt, commitRowMs?:number, queryMs?:number, sinkObservedMs?:number }
type Cut = {pin:Pin, start:number, published:number, observed:number, proof:string[], compact:boolean,
  reverse:boolean, pendingAtPublication:number, queryBytes:number, queryReads:number}
type Issue = {stage:string, at:number, message:string}
const reason = (e:unknown)=>(e instanceof Error ? e.message : String(e)).slice(0,200)

// Shared workload generators, answer hashes and independent receipt checks.
export {keys, command, evidence, expected, probes, reason, digest}
export function checkReceipt(row:Version, receipt:Receipt, cmd:Input, space:Space) {
  assert.equal(row.act,cmd.act)
  assert.equal(row.step,cmd.step)
  assert.equal(row.event,cmd.event)
  assert.equal(row.owner,writer(space,cmd.type,cmd.id))
  assert.deepEqual(identity(row),identity(space))
  assert.equal(row.id,cmd.id)
  assert.equal(row.type,cmd.type)
  assert.equal(row.deleted,cmd.deleted ?? 0)
  assert.equal(row.data,cmd.data ?? '')
  assert.equal(row.content,cmd.content ?? '')
  if (!row.deleted) assert.deepEqual(row.rels,cmd.rels)
  const intent={...cmd,actor:row.actor}
  const fields=[...new Set([...Object.keys(intent),'verb','ref','deleted'])].sort()
  const {owner,gen,epoch,obj,seq,act,step,type,id}=row
  assert.deepEqual(receipt,{
    ...identity(space),owner,gen,epoch,obj,seq,digest:row.digest,act,step,key:cmd.key,
    inputHash:digest(JSON.stringify(intent,fields)),result:{type,id},
  },'unexpected receipt, route, input hash or position')
}

// Inspect the wire format independently of the sender and runtime expander.
// The only value allowed to reach the private object reader is a checked SHA.
type Notice = {bytes:number,count:number,digest:string,first:string,last:string,
  prev:string,route:string,schema:'segment/ndjson-v1',sha:string}
const noticeKeys=['bytes','count','digest','first','last','prev','route','schema','sha']
const strictText=(bytes:Uint8Array)=>new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes)
export function notices(bytes:Uint8Array):Notice[] {
  const limit=16<<20
  assert(bytes.length>0 && bytes.length<=limit,'notice object length')
  const body=bytes[0]===31 && bytes[1]===139?gunzipSync(bytes,{maxOutputLength:limit}):bytes
  const result:Notice[]=[]
  for (const line of strictText(body).replace(/\n$/,'').split('\n')) {
    const value=JSON.parse(line)
    const items=Array.isArray(value)?value:[value]
    // JSON.parse alone would discard duplicate payload fields. Strip quoted
    // tokens and verify exactly one name/value pair per object, even in lists.
    const shape=line.replace(/"(?:[^"\\]|\\.)*"/g,'').replace(/\s/g,'')
    const single='{:}'
    assert(items.length && result.length+items.length<=512 && (Array.isArray(value)
      ? shape==='['+items.map(()=>single).join(',')+']' : shape===single),'invalid notice wrapper')
    for (const item of items) {
      assert.deepEqual(Object.keys(item),['payload'])
      const raw=item.payload
      assert(typeof raw==='string' && raw.length<=1024,'invalid notice size')
      const n:Notice=JSON.parse(raw)
      assert(n && n.schema==='segment/ndjson-v1' && JSON.stringify(n,noticeKeys)===raw,'invalid notice encoding')
      for (const h of [n.digest,n.prev,n.route,n.sha]) assert(typeof h==='string' && /^[a-f0-9]{64}$/.test(h),'invalid SHA')
      for (const p of [n.first,n.last]) assert(typeof p==='string' && /^[1-9][0-9]{0,19}$/.test(p)
        && BigInt(p)<1n<<64n,'invalid position')
      assert(Number.isSafeInteger(n.bytes) && n.bytes>0 && n.bytes<=8<<20 &&
        Number.isSafeInteger(n.count) && n.count>0 && n.count<=4096 &&
        BigInt(n.last)-BigInt(n.first)+1n===BigInt(n.count),'invalid notice bounds')
      result.push(n)
    }
  }
  return result
}

export function segmentRows(n:Notice,bytes:Uint8Array) {
  assert.equal(bytes.length,n.bytes,'segment length')
  assert.equal(digest(bytes),n.sha,'segment checksum')
  const text=strictText(bytes)
  assert(text.endsWith('\n'),'partial segment')
  const lines=text.slice(0,-1).split('\n')
  assert.equal(lines.length,n.count,'segment count')
  let prev=n.prev
  const rows=lines.map((raw,i)=>{
    const row:Version=JSON.parse(raw)
    assert.equal(raw,wireText(row),'unexpected segment encoding')
    const route=digest(JSON.stringify([scopeKey(row),row.owner,row.gen,row.epoch,row.obj]))
    assert.equal(route,n.route,'wrong segment route')
    assert.equal(row.seq,String(BigInt(n.first)+BigInt(i)),'noncontiguous segment')
    assert.equal(row.prev,prev,'broken segment chain')
    prev=row.digest
    return {row,raw}
  })
  assert.equal(prev,n.digest,'wrong segment terminal')
  return rows
}

export async function runTrial(options:Trial) {
  const {space,client,id,rate,seconds,archive,maxOffered=4096} = options
  const fixed=workload(options)
  const planned=rate*seconds
  assert(!options.readSegment || fixed.format==='pipeline','segment notices require pipeline input')
  assert(/^[a-z0-9._-]{1,100}$/i.test(id),'invalid trial id')
  assert([1,10,100].includes(fixed.owners) && [1,4,16].includes(fixed.projectors),'screen topology')
  assert(Number.isSafeInteger(maxOffered) && maxOffered>0 && maxOffered<=8192 &&
    Number.isSafeInteger(planned) && planned>0 && planned<=maxOffered && rate>0 && rate<=1000 &&
    seconds>0 && seconds<=120 && Number.isSafeInteger(fixed.intervalMs) &&
    fixed.intervalMs>=20 && fixed.intervalMs<=5000 && 1000*seconds/fixed.intervalMs<fixed.maxCuts,
    'screen admission bound')
  const ids=keys(space,fixed.slots)
  const scope=identity(space)
  const requests=probes(ids[0])
  const sync:NonNullable<Trial['sync']>=options.sync ?? (async (o,phase)=>
    fixed.format==='pipeline' && phase==='poll' ? (await client.advance(space,o)).pin : client.sync(space,o))
  const meters={sessions:0,sessionHits:0,sync:0,compactions:0,successfulCompactions:0,ownerStatus:0,historyPages:0,
    mutationAttempts:0,retries:0,mutationInputBytes:0,receiptBytes:0,queryAttempts:0,
    queryBytes:0,metadataBytes:0,footerBytes:0,queryReads:0,ranges:0,archiveSnapshots:0,
    archiveReadBytes:0,archiveReads:0,missedTicks:0,maxInFlight:0,maxQueued:0,
    observerHashWallMs:0,archiveWallMs:0,compactionWallMs:0,segmentReads:0,segmentReadBytes:0}
  const samples:Sample[]=[]
  const cuts:Cut[]=[]
  const failures:Issue[]=[], waits:Issue[]=[]
  const fail=(stage:string,error:unknown)=>failures.push({stage,at:now(),message:reason(error)})
  const getOwner=(owner:string)=>client.owner(scope,owner)
  const stored=new Map<string,{sha:string,first:number}>()
  const segments=new Map<string,number>()
  const noticeProof:{key:string,sha:string,bytes:number,first:number,notices:Notice[]}[]=[]
  let finalFiles:SinkFile[]=[]
  let finalProof:ReturnType<ReturnType<typeof openFileAudit>['finish']>|undefined
  let shadow:Awaited<ReturnType<typeof verifyShadow>>|undefined
  let warmRead:Answer['stats']|undefined, firstRead:Answer['stats']|undefined
  let started=now(), finishedOffer=started, drained=started, archiveVerifiedAt=0
  let committed=0, queryable=0, sinkVerified=0, verified=0, queued=0
  let finalPending:number|null=null
  let exact=false, writesDone=false
  const stopPolling=new AbortController()
  const begin=now()
  const cpu=process.cpuUsage()
  const active=new Set<Promise<void>>()
  const tail=new Map<string,Promise<void>>()
  async function status() {
    meters.ownerStatus+=space.owners.length
    return Promise.all(space.owners.map(owner=>getOwner(owner).status()))
  }
  async function query(q:Query, pin:Pin) {
    meters.queryAttempts++
    const a=await client.query([scope],q,{asOf:[pin.commit]})
    return account(a,pin,now())
  }
  function account(a:Answer,pin:Pin,received:number) {
    assert.deepEqual(a.pins,[pin],'query answered a different pin')
    const s=a.stats
    meters.queryReads+=s.reads
    meters.queryBytes+=s.bytes
    meters.metadataBytes+=s.metadataBytes
    meters.footerBytes+=s.footerBytes
    meters.ranges+=s.ranges
    return {a,received}
  }
  async function readCut(pin:Pin) {
    if (!options.readSession) return Promise.all(requests.map(q=>query(q,pin)))
    meters.queryAttempts+=requests.length
    meters.sessions++
    const {answers,stats}=await client.querySession([scope],requests,{asOf:[pin.commit]})
    const received=now()
    assert.equal(answers.length,requests.length)
    assert.equal(answers.reduce((n,a)=>n+a.stats.reads,0),stats.reads)
    meters.sessionHits+=stats.hits
    return answers.map(a=>account(a,pin,received))
  }
  async function capture(final:boolean) {
    const at=now()
    meters.archiveSnapshots++
    const files=await archive()
    const seen=now()
    let bytes=0
    const names=new Set<string>()
    for (const f of files) {
      assert(!names.has(f.key),'duplicate file listing')
      names.add(f.key)
      meters.archiveReads++
      bytes+=f.bytes.byteLength
      meters.archiveReadBytes+=f.bytes.byteLength
      assert(bytes<=fixed.maxArchiveBytes,'archive admission bound')
      const sha=digest(f.bytes)
      const previous=stored.get(f.key)
      if (previous) assert.equal(sha,previous.sha,'sink object changed')
      else stored.set(f.key,{sha,first:seen})
      if (options.readSegment && (!previous || final)) {
        const batch=notices(f.bytes)
        if (!previous) noticeProof.push({key:f.key,sha,bytes:f.bytes.byteLength,first:seen,notices:batch})
        for (const n of batch) {
          assert(meters.segmentReads<1024 && meters.segmentReadBytes+n.bytes<=fixed.maxArchiveBytes,
            'segment admission bound')
          meters.segmentReads++
          const body=await options.readSegment(n.sha)
          const received=now()
          meters.segmentReadBytes+=body.byteLength
          segmentRows(n,body)
          const key='segments/'+n.sha+'.ndjson'
          if (!segments.has(key)) segments.set(key,received)
          if (final) finalFiles.push({key,bytes:body})
        }
      }
    }
    if (final) {
      assert.equal(stored.size,names.size,'sink lost a previously observed object')
      if (!options.readSegment) finalFiles=files
    }
    meters.archiveWallMs+=now()-at
  }
  async function issue(s: Sample) {
    const cmd=command(s.index,ids)
    const owner=writer(space,cmd.type,cmd.id)
    const api=getOwner(owner)
    async function attempt() {
      meters.mutationAttempts++
      meters.mutationInputBytes+=Buffer.byteLength(JSON.stringify(cmd))
      const receipt=await api.mutate(cmd)
      meters.receiptBytes+=Buffer.byteLength(JSON.stringify(receipt))
      return receipt
    }
    queued--
    s.dispatched=now()
    const receipt=await attempt()
    s.received=now()
    s.receipt=receipt
    assert(receipt.act===cmd.act && receipt.owner===owner && receipt.key===cmd.key,'wrong receipt')
    if (s.index%fixed.retryEvery===0) {
      meters.retries++
      assert.deepEqual(await attempt(),receipt,'retry changed a receipt')
    }
  }
  async function pulse(final:boolean) {
    const start=now()
    const compact=final || (cuts.length+1)%fixed.compactEvery===0
    const reverse=final || (cuts.length+1)%fixed.deferredReverseEvery!==0
    meters.sync++
    if (compact) meters.compactions++
    let pin:Pin
    try { pin=await sync({compact,reverse},final?'drain':'poll') }
    catch(e) {
      if (!reason(e).includes('missing sink intervals')) throw e
      waits.push({stage:'sink lag',at:now(),message:reason(e)})
      return false
    } finally { if (compact) meters.compactionWallMs+=now()-start }
    if (compact) meters.successfulCompactions++
    const published=now()
    const pendingAtPublication=samples.length - pin.heads.reduce((sum,h)=>sum+Number(h.seq),0)
    const replies=await readCut(pin)
    const observed=Math.max(...replies.map(r=>r.received))
    const cpuStart=now()
    const proof=replies.map(({a})=>evidence(a.rows))
    meters.observerHashWallMs+=now()-cpuStart
    cuts.push({pin,start,published,observed,compact,reverse,pendingAtPublication,proof,
      queryBytes:replies.reduce((n,r)=>n+r.a.stats.bytes,0),queryReads:replies.reduce((n,r)=>n+r.a.stats.reads,0)})
    await capture(final)
    return true
  }
  async function consume() {
    let due=started+fixed.intervalMs
    while (!writesDone && !failures.length) {
      await sleep(Math.max(0,due-now()),undefined,{signal:stopPolling.signal}).catch(e=>{if (!writesDone) throw e})
      if (writesDone || failures.length) break
      assert(meters.sync<fixed.maxCuts,'sync admission bound')
      await pulse(false)
      due+=fixed.intervalMs
      while (due<now()) { meters.missedTicks++; due+=fixed.intervalMs }
    }
  }

  let stage='warmup'
  try {
    const initial=await status()
    assert(initial.every((s,i)=>s.committed.seq==='0' && s.committed.owner===space.owners[i]),'expected fresh owners')
    meters.queryAttempts++
    await assert.rejects(client.query([scope,{...scope,tenant:scope.tenant+'-denied'}],requests[3]),/forbidden/)
    meters.sync++
    const empty=await sync({compact:false,reverse:true},'warmup')
    assert(empty.heads.every(h=>h.seq==='0'),'nonempty warmup')
    await query(requests[3],empty)
    stage='offer'
    started=now()
    const consumer=consume().catch(e=>{fail('publication',e)})
    for (let index=0;index<planned && !failures.length;index++) {
      const scheduled=started+index*1000/rate
      if (scheduled>now()) await sleep(Math.ceil(scheduled-now()))
      if (failures.length) break
      if (active.size>=fixed.maxInflight) { fail(stage,'outstanding request limit'); break }
      const s:Sample={index,scheduled,submitted:now()}
      samples.push(s)
      const key=ids[index%ids.length]
      const request=(tail.get(key) ?? Promise.resolve()).then(()=>issue(s)).catch(e=>{fail('mutation '+index,e)})
      tail.set(key,request)
      active.add(request)
      meters.maxInFlight=Math.max(meters.maxInFlight,active.size)
      meters.maxQueued=Math.max(meters.maxQueued,++queued)
      void request.then(()=>{active.delete(request)})
    }
    if (!failures.length && now()<started+seconds*1000) await sleep(started+seconds*1000-now())
    finishedOffer=now()
    await Promise.all(active)
    writesDone=true
    stopPolling.abort()
    await consumer
    stage='drain'
    // Observe the final offered changes at the same public query boundary
    // on every arm, even when the managed archive needs another roll.
    if (fixed.format==='pipeline') await pulse(false)
    const deadline=now()+fixed.pendingBudgetMs
    while (!(await pulse(true))) {
      assert(now()<deadline && meters.sync<fixed.maxCuts,'sink drain deadline')
      await sleep(fixed.format==='pipeline' ? 3000 : fixed.intervalMs)
    }
    drained=now()
    stage='owner audit'
    const states=await status()
    finalPending=states.reduce((n,s)=>n+s.pending,0)
    const history:Version[]=[]
    for (const [i,owner] of space.owners.entries()) {
      const s=states[i]
      assert.equal(s.committed.owner,owner)
      assert(BigInt(s.committed.seq)<=BigInt(planned),'unexpected owner growth')
      assert.equal(BigInt(s.receipts),BigInt(s.committed.seq),'receipt count')
      let after='0'
      while (BigInt(after)<BigInt(s.committed.seq)) {
        meters.historyPages++
        const page=await getOwner(owner).history(after,100)
        assert(page.length>0 && BigInt(page.at(-1)!.seq)>BigInt(after),'stalled history page')
        history.push(...page)
        after=page.at(-1)!.seq
      }
    }
    const model=auditHistory(states.map(s=>s.committed),history)
    committed=history.length
    const byAction=new Map(history.map(row=>[row.act,row]))
    assert.equal(byAction.size,committed,'repeated action')
    for (const s of samples) {
      const cmd=command(s.index,ids)
      const row=byAction.get(cmd.act)
      if (!row) { assert(!s.receipt,'missing acknowledged mutation'); continue }
      s.commitRowMs=row.ts
      assert(s.receipt,'unconfirmed receipt')
      checkReceipt(row,s.receipt,cmd,space)
    }
    stage='sink audit'
    const wireFormat=options.readSegment?'local':fixed.format
    const audit=openFileAudit(model,wireFormat)
    const observed=new Map<string,number>()
    for (const file of finalFiles) {
      audit.accept(file.key,file.bytes)
      const seen=options.readSegment ? segments.get(file.key)! : stored.get(file.key)!.first
      const bytes=file.bytes[0]===31 && file.bytes[1]===139 ?
        gunzipSync(file.bytes,{maxOutputLength:fixed.maxArchiveBytes}) : Buffer.from(file.bytes)
      for (const line of bytes.toString().trimEnd().split('\n')) {
        const rows=JSON.parse(line)
        for (const value of Array.isArray(rows)?rows:[rows]) {
          const row=wireFormat==='pipeline'?JSON.parse(value.payload):value
          observed.set(row.digest,Math.min(seen,observed.get(row.digest) ?? Infinity))
        }
      }
    }
    finalProof=audit.finish()
    archiveVerifiedAt=now()
    sinkVerified=finalProof.unique
    stage='cut audit'
    const firstSeen=new Map<string,number>()
    const prior=new Map<string,bigint>()
    for (const cut of cuts) {
      const target=new Map(cut.pin.heads.map(h=>[h.owner,h]))
      assert.equal(target.size,space.owners.length,'incomplete source vector')
      for (const {committed:h} of states) {
        const p=target.get(h.owner)
        assert(p && h.obj===p.obj && h.gen===p.gen && h.epoch===p.epoch &&
          BigInt(p.seq)>= (prior.get(h.owner) ?? 0n) && BigInt(p.seq)<=BigInt(h.seq),'wrong owner cut')
        prior.set(h.owner,BigInt(p.seq))
      }
      const rows=history.filter(row=>BigInt(row.seq)<=BigInt(target.get(row.owner)!.seq))
      const atPin=auditHistory(cut.pin.heads,rows)
      assert.deepEqual(cut.proof,expected(atPin,ids[0]),'timed answer mismatch')
      for (const row of rows) if (!firstSeen.has(row.digest)) firstSeen.set(row.digest,cut.observed)
    }
    queryable=firstSeen.size
    for (const s of samples) if (s.receipt) {
      s.queryMs=firstSeen.get(s.receipt.digest)
      s.sinkObservedMs=observed.get(s.receipt.digest)
    }
    stage='sink audit'
    assert(finalProof.complete,'incomplete sink proof')
    stage='debt'
    const final=cuts.at(-1)!.pin
    for (const s of states) {
      assert.deepEqual(s.committed,s.audited,'audit debt')
      assert.deepEqual(s.committed,s.published,'publication debt')
      assert.deepEqual(s.committed,s.delivered,'delivery debt')
    }
    assert.equal(finalPending,0)
    stage='shadow'
    const pointId=ids[Math.min(samples.length,ids.length)-1] ?? ids[0]
    const point=async()=>{
      const {a}=await query({kind:'point',id:pointId},final)
      assert.equal(evidence(a.rows),expected(model,pointId)[5],'point answer mismatch')
      return a.stats
    }
    firstRead=await point()
    warmRead=await point()
    shadow=await verifyShadow(model,[scope],async q=>(await query(q,final)).a,
      [{kind:'incoming',target:'github.com/vercel',match:'base'},{kind:'incoming',target:repo},
        {kind:'incoming',target:'github.com',match:'domain'},{kind:'where',where:{tier:'1'}}])
    assert.equal(queryable,committed)
    assert.equal(samples.length,committed)
    verified=samples.filter(s=>s.queryMs && s.sinkObservedMs && s.commitRowMs).length
    exact=verified===committed
    assert(exact,'missing verified endpoint')
  } catch(e) { fail(stage,e) }
  const ended=now()
  const elapsedMs=ended-begin
  const commits=samples.filter(s=>s.commitRowMs)
  const answered=commits.filter(s=>s.queryMs && s.received)
  const unresolved=commits.filter(s=>!s.queryMs || !s.sinkObservedMs)
  const timings={
    schedulingLag:distribution(samples.map(s=>s.submitted-s.scheduled)),
    generatorQueue:distribution(samples.filter(s=>s.dispatched).map(s=>s.dispatched!-s.submitted)),
    commitToQuery:distribution(answered.map(s=>s.queryMs!-s.commitRowMs!)),
    responseToQuery:distribution(answered.map(s=>s.queryMs!-s.received!)),
    commitToObservedSink:distribution(commits.filter(s=>s.sinkObservedMs).map(s=>s.sinkObservedMs!-s.commitRowMs!)),
    oldestPending:distribution(commits.map(s=>Math.max(s.queryMs??ended,s.sinkObservedMs??ended)-s.commitRowMs!)),
    arrivalToQuery:distribution(answered.map(s=>s.queryMs!-s.scheduled)),
    clockSkewLowerBound:distribution(commits.filter(s=>s.dispatched && s.received).map(s=>Math.max(0,s.dispatched!-s.commitRowMs!,s.commitRowMs!-s.received!)))
  }
  const accepted=samples.filter(s=>s.receipt).length
  const p99Ms=timings.commitToQuery.p99
  const oldestPendingMs=timings.oldestPending.max
  if (p99Ms!==null && p99Ms>fixed.p99BudgetMs) fail('freshness','p99 exceeded')
  if (oldestPendingMs!==null && oldestPendingMs>fixed.pendingBudgetMs) fail('backlog','pending age exceeded')
  if ((timings.schedulingLag.max??0)>fixed.maxSchedulingLagMs) fail('offer','schedule slip')
  if ((timings.generatorQueue.max??0)>fixed.maxSchedulingLagMs) fail('offer','same-key queue slip')
  if ((timings.clockSkewLowerBound.max??0)>5) fail('clock','commit row outside client request interval')
  const perSecond=(count:number)=>1000*count/Math.max(1,elapsedMs)
  return { id, startedAt:new Date(started).toISOString(), fixed, workloadHash:digest(JSON.stringify(fixed)),
    rate,seconds,planned,offered:samples.length,accepted,committed,sinkVerified,queryable,verified,
    pass:exact && !failures.length && planned===verified, exact, scored:false,
    unscored:'Bounded admission screen. No sustained capacity bracket, replay certification or all-in billing.',
    p99Ms,oldestPendingMs,finalPending,elapsedMs,warmupMs:started-begin,offerMs:finishedOffer-started,
    fillMs:cuts.length ? cuts[0].observed-started : null,drainMs:Math.max(0,drained-finishedOffer),
    verificationMs:ended-Math.max(drained,finishedOffer),archiveVerifiedAt,
    ratesIncludingVerification:{accepted:perSecond(accepted),committed:perSecond(committed),
      sinkVerified:perSecond(sinkVerified),queryable:perSecond(queryable),verified:perSecond(verified)},
    timestampSource:'owner transaction row timestamp; response timestamp is a separate client observation',
    unresolved:unresolved.length,observerProcessCpuMicros:process.cpuUsage(cpu),billing:null,
    timings,meters,pointBytes:{first:firstRead,repeated:warmRead,coldCacheVerified:false},shadow,finalProof,
    noticeProof,cuts,samples,waits,failures }
}
