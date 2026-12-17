// Local Gate 7 fault exercise. One workerd at a time and one fixed-rate
// stream. Branch writes and control-plane calls are additional measured work.
import assert from 'node:assert/strict'
import {mkdtemp,readFile,readdir,rename,rm,statfs} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'
import {routeKey,sha256,type Head,type Receipt,type Version} from 'digital-objects/durable-contract'
import {branchSpaces,rehearseBranches} from '../preview/branches.ts'
import {connect,type Input} from '../src/client.ts'
import {identity,writer,type Space} from '../src/definition.ts'
import {bundleWorker,local} from '../src/local.ts'
import type {Pin} from '../src/projection/model.ts'
import {openFileAudit} from '../test/oracle/archive.ts'
import {auditHistory,wireText,type Model} from '../test/oracle/history.ts'
import {checkReceipt,evidence,expected,probes} from './driver.ts'

type Client=ReturnType<typeof connect>
const target='https://schema.org.ai/Dataset'
const type='Post',id='heartbeat'
const heat:Space={tenant:'synthetic',env:'dev',ns:'mixed.invalid/heat',branch:'main',variant:'control',
  order:'vector',owners:['east','west']}
const fast=writer(heat,type,id)
let lagId='slow'
while (writer(heat,type,lagId)===fast) lagId+='x'
const slow=writer(heat,type,lagId)
const position=(pin:Pin,owner:string)=>pin.heads.find(h=>h.owner===owner)!
const queries=probes(id)
const command=(id:string,n:number):Input=>({type,id,act:id+'-'+n,key:id+'-'+n,event:'edit',step:0,
  data:JSON.stringify({revision:n,tier:n%2?'1':1}),rels:[{verb:'about',ref:target,deleted:0}]})
const phases=['fork','conflict','lost-reply','restore-fence','source-gap','rollback','revoked','regranted']
type Write={due:number,offered:number,sent:number,ack:number,receipt:Receipt}
type Sample=Omit<Write,'receipt'> & {seq:string,digest:string,verified:number}
type Cut={commit:string,fast:number,slow:number,observed:number,proof:string,tail:number}
type Witness={phase:string,entered:number,seq:number,covered:number,verified:number,commit:string,digest:string}

// Check that a hot mutation was actually offered, acknowledged and served
// inside each interval. A large count before and after a fault is insufficient.
export function verifyOverlap({hot,witnesses,cuts}:{hot:Sample[],witnesses:Witness[],cuts:Cut[]}) {
  assert.deepEqual(witnesses.map(e=>e.phase),phases)
  for (const [i,w] of hot.entries()) {
    assert.equal(w.due,1000*i)
    assert.equal(w.seq,String(i+1))
    assert(w.due<=w.offered && w.offered<=w.sent && w.sent<=w.ack && w.sent-w.due<=2000)
    assert(w.sent<=w.verified && w.verified-w.sent<=10000)
  }
  let prior=-1
  for (const e of witnesses) {
    const w=hot[e.seq-1]
    const cut=cuts.find(c=>c.commit===e.commit)
    assert(w && w.digest===e.digest && /^[a-f0-9]{64}$/.test(e.digest))
    assert(cut && /^[a-f0-9]{64}$/.test(cut.proof) && cut.fast===e.covered && e.covered>=e.seq)
    assert(prior<=e.entered && e.entered<=w.due && w.ack<=cut.observed && cut.observed<=e.verified)
    prior=e.verified
  }
}

async function verifyArchive(dir:string,current:Model,retired:Model) {
  const active=current.openSinkAudit(),old=retired.openSinkAudit()
  const key=routeKey(retired.heads[0])
  const archive=openFileAudit({...current,openSinkAudit:()=>({
    accept(row:Version) { (routeKey(row)===key?old:active).accept(row) },
    finish() {
      const a=active.finish(),b=old.finish()
      return {complete:a.complete&&b.complete,unique:a.unique+b.unique,duplicates:a.duplicates+b.duplicates,
        missing:[...a.missing,...b.missing]}
    },
  })},'local')
  const names=(await readdir(dir)).filter(n=>n.endsWith('.ndjson'))
  assert(names.length<=8192)
  let bytes=0
  for (const name of names) {
    const data=await readFile(join(dir,name))
    bytes+=data.byteLength
    assert(bytes<=32<<20,'archive byte limit')
    archive.accept(name,data)
  }
  const proof=archive.finish()
  assert(proof.complete)
  return {unique:proof.unique,duplicates:proof.duplicates,files:names.length,bytes}
}

export interface MixedProgress {
  elapsedMs:number
  verified:number
  cuts:number
  phases:number
  calls:number
  peakRss:number
}

export async function mixed(seconds=20,progress?:(snapshot:MixedProgress)=>void) {
  assert(Number.isSafeInteger(seconds) && seconds>=20 && seconds<=3600)
  const capacity=await statfs(tmpdir())
  assert(capacity.bavail*capacity.bsize>2*1024**3,'local disk headroom')
  const branch=branchSpaces(),[live,trial,holdout]=branch
  const spaces=[heat,...branch]
  const token=crypto.randomUUID(),adminToken=crypto.randomUUID()
  const source=await bundleWorker()
  const dir=await mkdtemp(join(tmpdir(),'mixed-'))
  const archive=join(dir,'archive')
  const expires=Date.now()+(seconds+60)*1000
  let calls=0,peakRss=0
  const send:typeof fetch=async (url,init)=>{
    assert(++calls<=24000 && Date.now()<expires,'operation budget')
    peakRss=Math.max(peakRss,process.memoryUsage.rss())
    assert(peakRss<=512<<20,'observer RSS limit')
    assert.equal(new URL(String(url)).hostname,'127.0.0.1')
    return fetch(url,init)
  }
  const open=(grant:Space[])=>local(dir,{spaces,expires,intake:'checkpoint',parallelReads:4,
    principals:[
      {actor:'operator',session:'mixed',hash:sha256(adminToken),scopes:spaces,write:true,operate:true},
      {actor:'observer',session:'mixed',hash:sha256(token),scopes:grant,write:false,operate:false},
    ]},0,true,source)
  let dev:Awaited<ReturnType<typeof open>>|undefined
  let admin!:Client,reader!:Client
  const stop=new AbortController()
  const writes:Write[]=[],witnesses:Witness[]=[]
  const restarts:{begin:number,end:number,scopes:number}[]=[]
  let start=performance.now()
  const now=()=>performance.now()-start
  let producer=Promise.resolve(),failure:unknown
  // Only a Worker replacement and the single mutator share this lock. The
  // offer clock continues across replacements and dispatch delay is retained.
  let lock=Promise.resolve()
  function serial(fn:()=>Promise<void>) {
    lock=lock.then(fn)
    return lock
  }
  async function replace(grant:Space[]) {
    await serial(async()=>{
      const begin=now(),restart=!!dev
      await dev?.close()
      dev=undefined
      dev=await open(grant)
      admin=connect(dev.url,adminToken,send)
      reader=connect(dev.url,token,send)
      if (restart) restarts.push({begin,end:now(),scopes:grant.length})
    })
  }
  async function produce() {
    for (let i=0;i<seconds;i++) {
      stop.signal.throwIfAborted()
      const due=i*1000
      while (now()<due) await sleep(Math.ceil(due-now()),undefined,{signal:stop.signal})
      const offered=now()
      await serial(async()=>{
        const sent=now()
        assert(sent-due<=2000,'dispatch age exceeded')
        const receipt=await admin.owner(heat,fast).mutate(command(id,i+1))
        writes.push({due,offered,sent,ack:now(),receipt})
        assert.equal(receipt.seq,String(i+1))
      })
    }
  }
  const logs=new Map<string,Version[]>()
  async function history(head:Head) {
    const key=routeKey(head),rows=logs.get(key)??[]
    logs.set(key,rows)
    const last=Number(head.seq)
    while (last>rows.length) {
      const next=await admin.owner(identity(head),head.owner).history(String(rows.length),Math.min(100,last-rows.length))
      assert(next.length && rows.length+next.length<=last)
      rows.push(...next)
    }
    return rows.slice(0,last)
  }
  async function reference(heads:Head[]) {
    const rows:Version[]=[]
    for (const head of heads) rows.push(...await history(head))
    return auditHistory(heads,rows)
  }
  const cuts:Cut[]=[]
  const verifiedAt:number[]=[]
  async function verify(pins:Pin[]) {
    const heads=pins.flatMap(pin=>pin.heads)
    const model=await reference(heads)
    const result=await reader.querySession(pins.map(p=>p.scope),queries,{asOf:pins.map(p=>p.commit),atLeast:heads})
    for (const answer of result.answers) assert.deepEqual(answer.pins,pins)
    const hashes=result.answers.map(a=>evidence(a.rows))
    assert.deepEqual(hashes,expected(model,id))
    return {observed:now(),hashes,tail:result.answers[3].stats.pendingFiles}
  }
  async function observe(pin:Pin) {
    const {observed,hashes,tail}=await verify([pin])
    const count=Number(position(pin,fast).seq)
    assert(count>=verifiedAt.length)
    while (verifiedAt.length<count) verifiedAt.push(observed)
    cuts.push({commit:pin.commit,fast:count,slow:Number(position(pin,slow).seq),
      observed,proof:sha256(JSON.stringify(hashes)),tail})
    progress?.({elapsedMs:observed,verified:count,cuts:cuts.length,phases:witnesses.length,calls,peakRss})
    return hashes
  }
  async function advance(reverse=true) {
    const {pin,meter}=await admin.advance(heat,{repair:false,reverse,compact:reverse && cuts.length%4===3})
    assert(meter.complete)
    await observe(pin)
    return pin
  }
  async function overlap(phase:string,reverse=true) {
    const entered=now()
    let write:Write|undefined
    while (!(write=writes.find(w=>w.due>=entered))) {
      if (failure) throw failure
      assert(now()-entered<5000 && entered<=(seconds-1)*1000,'no hot write during '+phase)
      await sleep(20)
    }
    const pin=await advance(reverse)
    const covered=Number(position(pin,fast).seq)
    const seq=Number(write.receipt.seq)
    assert(covered>=seq)
    const row=(await history(position(pin,fast)))[seq-1]
    checkReceipt(row,write.receipt,command(id,seq),heat)
    witnesses.push({phase,entered,seq,covered,verified:now(),commit:pin.commit,digest:row.digest})
    return pin
  }
  async function coast(fraction:number) {
    const end=seconds*1000*fraction
    while (now()<end) {
      if (failure) throw failure
      await sleep(Math.min(4000,Math.ceil(end-now())))
      if (writes.length>verifiedAt.length) await advance()
    }
  }
  try {
    await replace([heat,live])
    const lag=admin.owner(heat,slow)
    const opening=await lag.mutate(command(lagId,1))
    const slowWrites=[opening]
    const base=await admin.sync(heat)
    assert.equal(position(base,slow).digest,opening.digest)
    const baseline=await verify([base])
    await assert.rejects(reader.query([heat,holdout],queries[3]),/forbidden/)
    start=performance.now()
    producer=produce().catch(error=>{failure=error})

    let lost:Receipt|undefined,retired:Model|undefined,restored=false
    const operator:Client={...admin,owner(s,o) {
      const owner=admin.owner(s,o)
      return {...owner,async mutate(cmd,gen) {
        // The rehearsal discards the reply to the first committed merge
        // command. Its replay reaches here with the original idempotency key.
        if (lost && cmd.act===lost.act) await overlap('lost-reply')
        const receipt=await owner.mutate(cmd,gen)
        if (cmd.event==='branch.merge' && !lost) lost=receipt
        return receipt
      }}
    },async restore(s,input) {
      if (!retired) {
        retired=await reference([input.expected])
        await assert.rejects(admin.restore(s,{...input,stopAfter:'published'}),/injected_published/)
        await assert.rejects(reader.query([live],queries[3]),/restore_in_progress/)
        const old=await reader.query([live],queries[3],{asOf:[input.commit]})
        assert.equal(old.pins[0].commit,input.commit)
        await overlap('restore-fence')
        await assert.rejects(reader.query([live],queries[3]),/restore_in_progress/)
        restored=true
      }
      return admin.restore(s,input)
    }}
    const branchProof=await rehearseBranches(operator,branch,async stage=>{
      if (stage==='fork planned') await overlap('fork')
      if (stage==='merge resolved') await overlap('conflict')
    },{rollMs:0,reader})
    assert(lost && retired && restored)
    const catalog=await admin.sync(live)
    assert.equal(branchProof.retry.digest,position(catalog,branchProof.retry.owner).digest)
    await coast(.25)

    // Remove only the next interval of the second writer in this private
    // archive. Leave its successor visible so a false skip is observable.
    const gap=await lag.mutate(command(lagId,2))
    slowWrites.push(gap)
    await assert.rejects(admin.sync(heat,{failBeforeHead:true}),/injected/)
    const held=join(dir,'held')
    const key=(await history({...position(base,slow),seq:gap.seq,digest:gap.digest}))[1]
    checkReceipt(key,gap,command(lagId,2),heat)
    const file=join(archive,sha256(wireText(key)+'\n')+'.ndjson')
    await rename(file,held)
    try {
      const tail=await lag.mutate(command(lagId,3))
      slowWrites.push(tail)
      await assert.rejects(admin.sync(heat,{repair:false}),/missing sink/)
      const prefix=await overlap('source-gap',false)
      assert.equal(position(prefix,slow).digest,opening.digest)
      assert(cuts.at(-1)!.tail>0)
      await assert.rejects(reader.query([heat],queries[3],{atLeast:[tail]}),/not covered/)
      assert.equal((await lag.status()).pending,2)
    } finally { await rename(held,file) }
    const caught=await admin.sync(heat,{repair:false,compact:true})
    assert.equal(position(caught,slow).seq,'3')
    await observe(caught)
    await coast(.5)

    await admin.setReadPin(heat,'incoming',base.commit,null)
    await assert.rejects(admin.setReadPin(heat,'incoming',null,null),/flag_conflict/)
    await assert.rejects(reader.setReadPin(heat,'incoming',null,base.commit),/forbidden/)
    async function rolledBack(pin:Pin) {
      const result=await reader.query([heat],queries[3])
      assert.deepEqual(result.pins,[base])
      assert.equal(evidence(result.rows),baseline.hashes[3])
      await assert.rejects(reader.query([heat],queries[3],{atLeast:[position(pin,fast)]}),/not covered/)
      const current=await reader.query([heat],queries[5])
      assert.deepEqual(current.pins,[pin])
      assert.equal(current.rows[0].digest,position(pin,fast).digest)
    }
    const latest=await overlap('rollback')
    await rolledBack(latest)
    const together=await verify([latest,catalog])
    // The exact same reader token loses its catalog grant on a real serial
    // restart. Never authorize old pins using an obsolete policy snapshot.
    await replace([heat])
    const denied=()=>reader.querySession([heat,live],queries,{asOf:[latest.commit,catalog.commit]})
    await assert.rejects(denied(),/forbidden/)
    await assert.rejects(reader.query([live],queries[3]),/forbidden/)
    const restricted=await overlap('revoked')
    await assert.rejects(denied(),/forbidden/)
    await rolledBack(restricted)
    await admin.setReadPin(heat,'incoming',null,base.commit)
    const current=await reader.query([heat],queries[3],{atLeast:[position(restricted,fast)]})
    assert.deepEqual(current.pins,[restricted])
    assert.equal(evidence(current.rows),(await verify([restricted])).hashes[3])
    await coast(.75)

    await replace([heat,live])
    assert.deepEqual((await verify([latest,catalog])).hashes,together.hashes)
    await assert.rejects(reader.query([heat,trial],queries[3]),/forbidden/)
    assert.equal((await admin.readPins(heat)).incoming,null)
    await verify([await overlap('regranted'),catalog])
    await coast(1)
    await producer
    if (failure) throw failure
    assert.equal(writes.length,seconds)
    const final=await admin.sync(heat,{compact:true,repair:false})
    await observe(final)
    assert.equal(cuts.at(-1)!.tail,0)
    assert.equal(verifiedAt.length,seconds)
    const currentHeads:Head[]=[]
    for (const space of spaces) for (const owner of space.owners) {
      const status=await admin.owner(space,owner).status()
      assert.equal(status.pending,0)
      assert.equal(status.receipts,Number(status.committed.seq))
      for (const progress of [status.delivered,status.audited,status.published]) assert.deepEqual(progress,status.committed)
      currentHeads.push(status.committed)
    }
    const latestModel=await reference(currentHeads)
    const rows=await history(position(final,fast))
    for (const [i,w] of writes.entries()) checkReceipt(rows[i],w.receipt,command(id,i+1),heat)
    const delayed=await history(position(final,slow))
    for (const [i,r] of slowWrites.entries()) checkReceipt(delayed[i],r,command(lagId,i+1),heat)
    const sink=await verifyArchive(archive,latestModel,retired)
    assert.equal(sink.unique,seconds+3+16)
    const hot=writes.map(({due,offered,sent,ack,receipt:{seq,digest}},i)=>({due,offered,sent,ack,seq,digest,verified:verifiedAt[i]}))
    verifyOverlap({hot,witnesses,cuts})
    const slip=writes.map(w=>w.sent-w.due)
    const age=writes.map((w,i)=>verifiedAt[i]-w.sent)
    assert(Math.max(...age)<=10000,'hot write age exceeded')
    return {worker:sha256(source),seconds,rate:1,calls,peakRss,sink,restarts,cuts,witnesses,hot,
      branchCuts:branchProof.shadows.length,maxDispatchSlipMs:Math.max(...slip),maxDispatchToVerifiedMs:Math.max(...age)}
  } finally {
    stop.abort()
    await producer
    await dev?.close()
    await rm(dir,{recursive:true,force:true})
  }
}

if (import.meta.main) {
  const [mode,duration]=process.argv.slice(2)
  assert(mode==='--local' && process.argv.length<=4,'expected --local [seconds]')
  console.log(JSON.stringify(await mixed(duration===undefined?20:Number(duration))))
}
