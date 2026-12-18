import assert from 'node:assert/strict'
import { closeSync, openSync, statSync } from 'node:fs'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { gunzipSync } from 'node:zlib'
import { startStallWitness, type StallPhase, type StallWitness } from './stall-witness.ts'
import { PublicationTrigger } from '../src/trigger.ts'
import { Miniflare } from 'miniflare'
import type { Head, Version } from 'digital-objects/durable-contract'
import { identity, writer } from '../src/definition.ts'
import type {Answer} from '../src/projection/model.ts'
import type {ArchiveScan,ArchiveStats} from '../src/local.ts'
import { Projection, type Doc, type Edge, type Pin, type Query } from '../src/projection/index.ts'
import { wireText } from '../test/oracle/history.ts'
import { checkReceipt, command, digest, evidence, expected, keys, notices, probes, reason, segmentRows, workload, type Trial } from './driver.ts'

type Publication = {compact:boolean,reverse:boolean,repair:boolean,failBeforeHead?:boolean}
export interface Sustained extends Omit<Trial,'archive'|'sync'|'maxOffered'> {
  campaignId:string
  diagnostics?:boolean
  inventory?:{take:()=>ArchiveScan[],stats:()=>ArchiveStats}
  receipt?:boolean
  coalesceMs?:number
  journal?:boolean
  variant:string
  revision:string|Record<string,string>
  evidencePath:string
  ramp:number[]
  recoveryHours:number
  archive:{list:()=>Promise<string[]>,read:(key:string)=>Promise<Uint8Array>}
  sync?:(options:Publication,phase:'warmup'|'poll'|'drain')=>Promise<Pin>
  // Hosted runs require an external spending guard covering non-client work too.
  guard?:(progress:{offered:number,calls:number,archiveBytes:number})=>void
  maxOffered?:number
  maxCalls?:number
  maxArchiveBytes?:number
  maxEvidenceBytes?:number
}

const sameRoute = (a:Head,b:Head) => a.owner===b.owner && a.obj===b.obj &&
  a.gen===b.gen && a.epoch===b.epoch && JSON.stringify(identity(a))===JSON.stringify(identity(b))
const position = ({owner,gen,epoch,obj,seq,digest,...row}:Version):Head =>
  ({...identity(row),owner,gen,epoch,obj,seq,digest})
const zero = '0'.repeat(64)
const startAt = (h:Head):Head => ({...h,seq:'0',digest:zero})
const hex = /^[a-f0-9]{64}$/

function specification(t:Sustained) {
  const intervalMs=t.intervalMs ?? (t.format==='pipeline'?5000:1000)
  const base=workload({...t,intervalMs,sync:undefined,archive:async()=>[]})
  const limit=t.maxOffered ?? 100_000
  const count=t.rate*t.seconds
  const maxCalls=t.maxCalls ?? 500_000
  const maxArchiveBytes=t.maxArchiveBytes ?? 512*1024**2
  const maxEvidenceBytes=t.maxEvidenceBytes ?? 1024**3
  for (const value of [t.id,t.campaignId,t.variant]) assert(/^[a-z0-9._-]{1,100}$/i.test(value),'identifier')
  assert(t.revision && Object.values(t.revision).length,'revision required')
  assert([1,10,100].includes(base.owners) && [1,4,16].includes(base.projectors),'topology')
  assert(Number.isInteger(intervalMs) && intervalMs>=50 && intervalMs<=15000,'poll interval')
  assert(Number.isInteger(t.seconds) && t.seconds>=1 && t.seconds<=8*3600 &&
    t.seconds*1000>=6*intervalMs && Number.isSafeInteger(count) && count>=3 &&
    Number.isSafeInteger(limit) && count<=limit && limit<=4_000_000,'admission bound')
  assert(t.ramp.includes(t.rate) && t.ramp.length>=2 && t.ramp.every((r,i)=>
    r>0 && r<=1000 && (!i || r>t.ramp[i-1])),'open-loop ramp')
  assert(Number.isFinite(t.recoveryHours) && t.recoveryHours>0,'retention')
  assert(Number.isSafeInteger(maxCalls) && maxCalls>=count && maxCalls<=20_000_000,'call budget')
  for (const b of [maxEvidenceBytes,maxArchiveBytes]) assert(Number.isSafeInteger(b) &&
    b>=1<<20 && b<=32*1024**3,'byte budget')
  assert(!t.receipt && !t.journal || (base.format==='local' && !t.sync && intervalMs<=1000),'local publication mode')
  assert(!t.inventory || (base.format==='local' && !t.sync && /-lanes[124]$/.test(t.variant)),'local inventory mode')
  assert(t.coalesceMs===undefined || t.receipt && [0,20].includes(t.coalesceMs) &&
    t.variant.endsWith('-coalesce'+t.coalesceMs),'unlabeled or invalid receipt delay')
  assert(!t.readSegment || base.format==='pipeline','segment notices require pipeline input')
  assert(base.format==='local' || (base.format==='pipeline' && typeof t.guard==='function'),'hosted guard')
  const {maxCuts:_,...common}=base
  return {...common,version:3,clock:'utc-endpoints-v1',intervalMs,maxOffered:limit,maxCalls,maxArchiveBytes,maxEvidenceBytes,
    recoveryHours:t.recoveryHours,ramp:[...t.ramp],ownersHash:digest(JSON.stringify(t.space.owners)),
    replay:'fresh Miniflare R2 from independently read sink, batches of 512, final six pinned reads',
    interruption:'reject publication before head after midpoint, resume with repair and compaction',
    offerSeconds:t.seconds,reserveSeconds:t.seconds>=3600 ? 300 : 0,
    endpoint:'last of six pinned authorized probe replies, from owner row time and request bounds',
    schedule:'fixed monotonic arrivals, balanced slots, same-key FIFO, no catch-up credit',
    maxClockDriftMs:10,maxFileBytes:16*1024**2}
}

function openEvidence(path:string,maxBytes:number) {
  closeSync(openSync(path,'wx',0o600))
  const db=new DatabaseSync(path)
  db.exec(`
    PRAGMA page_size=4096;
    PRAGMA max_page_count=${Math.floor(maxBytes/4096)};
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=NORMAL;
    PRAGMA journal_size_limit=4194304;
    CREATE TABLE samples(mono REAL NOT NULL,utc INTEGER NOT NULL);
    CREATE TABLE arrivals (idx INTEGER PRIMARY KEY, due REAL, submitted REAL, sent REAL, received REAL,
      sentUTC INTEGER, receivedUTC INTEGER, receipt TEXT, attempts INTEGER DEFAULT 0, error TEXT);
    CREATE TABLE journal (owner TEXT, seq INTEGER, digest TEXT NOT NULL, idx INTEGER UNIQUE, commitMs INTEGER,
      queryMs REAL, queryUTC INTEGER, raw TEXT, seen REAL, seenUTC INTEGER, PRIMARY KEY(owner,seq)) WITHOUT ROWID;
    CREATE TABLE objects (key TEXT PRIMARY KEY, hash TEXT, bytes INTEGER, seen REAL, seenUTC INTEGER);
    CREATE TABLE events (at REAL, kind TEXT, value TEXT);
  `)
  return db
}

// Validate the independent wire representation before comparing history and
// sink digests. No canonicalizer or row parser from the projection is used.
function verifyWire(row:Version, raw:string) {
  assert.equal(row.schema,1)
  assert.equal(raw,wireText(row),'noncanonical or unexpected fields')
  assert.match(row.digest,hex)
  assert(Number.isSafeInteger(row.ts) && row.ts>0 && typeof row.actor==='string' && row.actor.length &&
    typeof row.session==='string' && row.source==='digital-objects','invalid provenance')
  assert.equal(row.h,BigInt('0x'+digest(JSON.stringify([row.data,row.content])).slice(0,16)).toString())
  const fields=[...Object.keys(row).filter(k=>k!=='digest'),'verb','ref'].sort()
  assert.equal(digest(JSON.stringify(row,fields)),row.digest,'row digest')
}

function *decode(key:string, bytes:Uint8Array, fixed:ReturnType<typeof specification>) {
  assert(bytes.byteLength>0 && bytes.byteLength<=fixed.maxFileBytes,'invalid sink object length')
  const compressed=bytes[0]===31 && bytes[1]===139
  if (fixed.format==='local') assert(!compressed && key.split('/').at(-1)===digest(bytes)+'.ndjson','archive checksum')
  const body=compressed?gunzipSync(bytes,{maxOutputLength:fixed.maxFileBytes}):bytes
  const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(body)
  if (fixed.format==='local') assert(text.endsWith('\n'),'partial archive')
  let count=0
  for (const line of text.replace(/\n$/,'').split('\n')) {
    const item=fixed.format==='pipeline'?JSON.parse(line):{payload:line}
    for (const envelope of Array.isArray(item)?item:[item]) {
      assert.deepEqual(Object.keys(envelope),['payload'])
      const raw=envelope.payload
      assert.equal(typeof raw,'string')
      const row:Version=JSON.parse(raw)
      verifyWire(row,raw)
      count++
      yield {row,raw}
    }
  }
  assert(count,'empty sink file')
}

function distribution(db:DatabaseSync, expression:string) {
  const sql='FROM journal JOIN arrivals USING(idx) WHERE ('+expression+') IS NOT NULL'
  const n=Number(db.prepare('SELECT count(*) AS n '+sql).get()!.n)
  const ranks=[.5,.95,.99,1].map(p=>Math.ceil(p*n))
  const result:(number|null)[]=[null,null,null,null]
  let i=0
  for (const {v} of db.prepare('SELECT '+expression+' AS v '+sql+' ORDER BY v').iterate()) {
    i++
    for (let j=0;j<ranks.length;j++) if (ranks[j]===i) result[j]=Number(v)
  }
  return {n,p50:result[0],p95:result[1],p99:result[2],max:result[3]}
}

async function replay(db:DatabaseSync, final:Pin, samples:Query[], truth:string[]) {
  const mf=new Miniflare({host:'127.0.0.1',port:0,cf:false,modules:true,compatibilityDate:'2026-07-01',
    script:'export default {fetch(){return new Response(null)}}',r2Buckets:['REPLAY']})
  try {
    const writes={reads:0,bytes:0,putAttempts:0,putBytes:0}
    const projection=new Projection(await mf.getR2Bucket('REPLAY'),{onProjection:({coordinator})=>{
      writes.reads+=coordinator.reads
      writes.bytes+=coordinator.bytes
      writes.putAttempts+=coordinator.putAttempts
      writes.putBytes+=coordinator.putBytes
    }})
    const roster=new Map(final.heads.map(h=>[h.owner,startAt(h)]))
    const rows=db.prepare('SELECT raw FROM journal ORDER BY owner,seq').iterate()
    let batch:Version[]=[], count=0, publications=0
    async function publish(last:boolean) {
      publications++
      await projection.publish(final.scope,[...roster.values()],batch,{compact:last || publications%4===0,reverse:last})
      batch=[]
    }
    for (const {raw} of rows) {
      assert(typeof raw==='string','missing replay bytes')
      const row:Version=JSON.parse(raw)
      const previous=roster.get(row.owner)
      assert(previous && Number(previous.seq)+1===Number(row.seq) && previous.digest===row.prev,'broken sink chain')
      roster.set(row.owner,position(row))
      batch.push(row)
      count++
      if (batch.length===512) await publish(false)
    }
    await publish(true)
    const pin=await projection.pin(final.scope)
    assert.deepEqual(pin.heads,final.heads,'replay heads')
    let bytes=0
    for (const [i,q] of samples.entries()) {
      const a=await projection.query([pin.scope],q,{asOf:[pin.commit]})
      assert.deepEqual(a.pins,[pin])
      assert.equal(evidence(a.rows),truth[i],'replay answer mismatch')
      bytes+=a.stats.bytes
    }
    return {count,publications,pin,bytes,writes}
  } finally { await mf.dispose() }
}

export async function runTrial(t:Sustained) {
  const fixed=specification(t)
  const {client,space,rate,seconds}=t
  const scope=identity(space)
  const planned=rate*seconds
  const ids=keys(space,fixed.slots)
  const requests=probes(ids[0])
  const db=openEvidence(t.evidencePath,fixed.maxEvidenceBytes)
  let witness:StallWitness|undefined
  try {
    const mono=performance.now(), wall=Date.now()
    const now=()=>wall+(performance.now()-mono)
    const cpu=process.cpuUsage()
    // Optional observer experiment. Neither the grant nor the clock pauses
    // while the heartbeat runs. Never hold SQLite open across an await.
    if(t.diagnostics) {
      witness=await startStallWitness()
      db.exec('CREATE TABLE dispatch (idx INTEGER PRIMARY KEY, at REAL NOT NULL)')
    }
    const dispatchLog=witness && db.prepare('INSERT INTO dispatch VALUES(?,?)')
    let maxDispatchQueueMs=0
    const span=<T>(phase:StallPhase,f:()=>T)=>witness?witness.span(phase,f):f()
    function adjacent<T>(fn:()=>T):T {
      if(!witness) return fn()
      return span('sql',()=>{
        db.exec('BEGIN IMMEDIATE')
        try {
          const result=fn()
          assert(!(result instanceof Promise),'async_evidence_transaction')
          db.exec('COMMIT')
          return result
        } catch(error) {
          if(db.isTransaction) db.exec('ROLLBACK')
          throw error
        }
      })
    }
    const delays=monitorEventLoopDelay({resolution:10})
    delays.enable()
    let trigger:PublicationTrigger|undefined
    const meters={receiptPolls:0,watchdogPolls:0,hints:0,mergedHints:0,journalPolls:0,jointPolls:0,maxAuditDelayMs:0,sessions:0,sessionHits:0,calls:0,attempts:0,retries:0,historyPages:0,status:0,query:0,queryReads:0,queryBytes:0,
      metadataBytes:0,footerBytes:0,polls:0,compactions:0,repairAttempts:0,waits:0,missedTicks:0,
      archiveLists:0,archiveReads:0,archiveBytes:0,segmentReads:0,segmentReadBytes:0,duplicates:0,observerMs:0,observerMisses:0,
      clockSamples:0,maxEpochDriftMs:0,maxClockDriftMs:0,maxSchedulingLagMs:0,maxQueuedMs:0,maxInFlight:0,maxOutstanding:0,
      maxPending:0,maxReverseTail:0,lastReverseTail:0,peakRssBytes:0,maxClockSkewLowerBoundMs:0}
    const log=db.prepare('INSERT INTO events VALUES(?,?,?)')
    const record=(kind:string,value:unknown)=>span('record',()=>log.run(now(),kind,JSON.stringify(value)))
    const failures:{stage:string,message:string,at:number}[]=[]
    const fail=(stage:string,error:unknown)=>{
      failures.push({stage,message:reason(error),at:now()})
      if (failures.length>64) failures.length=64
    }
    let offered=0, accepted=0, audited=0, queryable=0, cuts=0
    let authoritative:number|null=null, finalPending:number|null=null
    let start=wall, offerEnd=wall, fill:number|null=null, drained:number|null=null
    let interrupted:number|null=null, recovered:number|null=null, beforeInterruption=0
    let pin:Pin|undefined, replayProof:Awaited<ReturnType<typeof replay>>|undefined
    let stage='warmup'
    const guard=()=>{
      assert(++meters.calls<=fixed.maxCalls,'call limit')
      t.guard?.({offered,calls:meters.calls,archiveBytes:meters.archiveBytes})
    }
    // Schedule exclusively by elapsed time. The source timestamp is UTC,
    // so record an actual UTC reading with every observed endpoint. Reject
    // a jump between adjacent observations OR within any measured interval.
    const stamp=db.prepare('INSERT INTO samples VALUES(?,?)')
    let lastOffset=0
    const sample=(at=now(),utc=Date.now())=>{
      const offset=utc-at
      meters.maxEpochDriftMs=Math.max(meters.maxEpochDriftMs,Math.abs(offset))
      meters.maxClockDriftMs=Math.max(meters.maxClockDriftMs,Math.abs(offset-lastOffset))
      span('sample',()=>stamp.run(at,utc))
      meters.clockSamples++
      lastOffset=offset
      return {at,utc}
    }
    sample(wall,wall)
    const observe=()=>{
      sample()
      meters.peakRssBytes=Math.max(meters.peakRssBytes,process.memoryUsage.rss())
    }
    const owner=(key:string)=>client.owner(scope,key)
    const heads=new Map<string,Head>()
    const docs=new Map<string,Doc>()
    const edges=new Map<string,Edge>()
    const truth=()=>expected({documents:[...docs.values()],edges:[...edges.values()]},ids[0])
    const active=new Set<Promise<void>>()
    const quarters=[{samples:0,sum:0},{samples:0,sum:0}]
    const waiting=new Map<number,Promise<void>>()
    const tail=new Map<string,Promise<void>>()
    const rememberSend=db.prepare('UPDATE arrivals SET sent=?,sentUTC=? WHERE idx=?')
    const rememberAttempt=db.prepare('UPDATE arrivals SET attempts=attempts+1 WHERE idx=?')
    const rememberArrival=db.prepare('INSERT INTO arrivals (idx,due,submitted) VALUES(?,?,?)')
    const rememberReceipt=db.prepare('UPDATE arrivals SET received=?,receivedUTC=?,receipt=? WHERE idx=?')
    const rememberError=db.prepare('UPDATE arrivals SET error=? WHERE idx=?')
    const receiptFor=db.prepare('SELECT sentUTC,receivedUTC,receipt FROM arrivals WHERE idx=?')
    const sourceRow=db.prepare(`
      INSERT INTO journal(owner,seq,digest,idx,commitMs,queryMs,queryUTC) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(owner,seq) DO UPDATE SET idx=excluded.idx,commitMs=excluded.commitMs,queryMs=excluded.queryMs,queryUTC=excluded.queryUTC
      WHERE journal.digest=excluded.digest AND journal.idx IS NULL`)
    const sinkRow=db.prepare(`
      INSERT INTO journal(owner,seq,digest,raw,seen,seenUTC) VALUES(?,?,?,?,?,?)
      ON CONFLICT(owner,seq) DO UPDATE SET raw=excluded.raw,seen=excluded.seen,seenUTC=excluded.seenUTC
      WHERE journal.digest=excluded.digest AND journal.raw IS NULL`)
    const stored=new Map<string,string>()
    const newFile=db.prepare('INSERT INTO objects VALUES(?,?,?,?,?)')
    let lastManaged=wall
    let joint=false
    let sweep:{decision:number,completed:number,scans:ArchiveScan[]}|undefined
    const inventoryProof=()=>sweep ? {sweep} : {}
    const callsync=async(opts:Publication,phase:'warmup'|'poll'|'drain')=>{
      guard()
      meters.polls++
      if (opts.repair) meters.repairAttempts++
      if (t.sync) return t.sync(opts,phase)
      joint=false
      const journal=t.journal && phase==='poll'
      const decision=journal || t.inventory ? now() : 0
      if (journal) {
        // Poll the authenticated journal immediately, without waiting for
        // archive I/O. Request a managed sweep after 1.8 seconds,
        // plus during post-fault recovery and the strict final drain.
        joint=decision-lastManaged>=1800 || interrupted!==null && recovered===null
        if (joint) meters.jointPolls++
        else meters.journalPolls++
      }
      let result
      try {
        result=journal ? await client.advance(scope,{...opts,managed:joint}) :
          await (fixed.format==='pipeline' && phase==='poll' ? client.advance : client.measureSync)(scope,opts)
      } finally {
        // A failed midpoint publish can still have verified a complete inventory.
        // Consume the service observations before the next single-flight call.
        if(t.inventory) sweep={decision,completed:now(),scans:t.inventory.take()}
      }
      assert(result.meter?.complete,'publication missing meter')
      record('projection',result.meter)
      return result.pin
    }
    async function states() {
      return Promise.all(space.owners.map(key=>{ guard(); meters.status++; return owner(key).status() }))
    }
    async function deny() {
      guard()
      meters.query++
      await assert.rejects(client.query([scope,{...scope,tenant:scope.tenant+'-denied'}],requests[3]),/forbidden/)
    }
    async function submit(idx:number, submitted:number) {
      const cmd=command(idx,ids)
      const api=owner(writer(space,cmd.type,cmd.id))
      const attempt=()=>{
        guard()
        meters.attempts++
        span('attempt',()=>rememberAttempt.run(idx))
      }
      adjacent(()=>{
        const {at:sent,utc:sentUTC}=sample()
        meters.maxQueuedMs=Math.max(meters.maxQueuedMs,sent-submitted)
        span('send',()=>rememberSend.run(sent,sentUTC,idx))
        attempt()
      })
      const dispatch=now()
      if(witness) maxDispatchQueueMs=Math.max(maxDispatchQueueMs,dispatch-submitted)
      const receipt=await api.mutate(cmd)
      // Capture the reply time before any evidence I/O.
      const received=now(),utc=Date.now()
      adjacent(()=>{
        const end=sample(received,utc)
        dispatchLog?.run(idx,dispatch)
        span('receipt',()=>rememberReceipt.run(end.at,end.utc,JSON.stringify(receipt),idx))
      })
      accepted++
      trigger?.observe()
      if (idx%fixed.retryEvery===0) {
        meters.retries++
        const end=witness?.begin('retry')
        try {
          attempt()
          assert.deepEqual(await api.mutate(cmd),receipt,'retry changed receipt')
        } finally {end?.()}
      }
    }

    async function query(q:Query, target:Pin, current=false) {
      guard()
      meters.query++
      const a=await client.query([scope],q,current ? {} : {asOf:[target.commit]})
      return account(a,target,sample())
    }
    function account(a:Answer,target:Pin,time:ReturnType<typeof sample>) {
      assert.deepEqual(a.pins,[target],'changed public pin')
      const s=a.stats
      meters.queryBytes+=s.bytes
      meters.queryReads+=s.reads
      meters.footerBytes+=s.footerBytes
      meters.metadataBytes+=s.metadataBytes
      meters.maxReverseTail=Math.max(meters.maxReverseTail,s.pendingFiles)
      return {a,received:time.at,utc:time.utc}
    }

    async function readCut(target:Pin) {
      if (!t.readSession) return Promise.all(requests.map(q=>query(q,target)))
      guard()
      meters.query+=requests.length
      meters.sessions++
      const {answers,stats}=await client.querySession([scope],requests,{asOf:[target.commit]})
      const received=sample()
      assert.equal(answers.length,requests.length)
      assert.equal(answers.reduce((n,a)=>n+a.stats.reads,0),stats.reads)
      meters.sessionHits+=stats.hits
      return answers.map(a=>account(a,target,received))
    }

    async function history(target:Pin, observed:number,observedUTC:number) {
      assert.deepEqual(target.scope,scope)
      assert.match(target.commit,hex)
      assert.equal(target.heads.length,heads.size,'incomplete vector')
      const unique=new Set<string>()
      for (const end of target.heads) {
        const from=heads.get(end.owner)
        assert(from && !unique.has(end.owner) && sameRoute(from,end),'owner roster changed')
        unique.add(end.owner)
        let after=from
        assert(Number(end.seq)<=offered && Number(end.seq)>=Number(after.seq),'source regression or unexpected writes')
        while (after.seq!==end.seq) {
          guard()
          meters.historyPages++
          const limit=Math.min(100,Number(end.seq)-Number(after.seq))
          const rows=await owner(end.owner).history(after.seq,limit)
          assert.equal(rows.length,limit,'source missing tail')
          for (const row of rows) {
            assert(sameRoute(row,end) && row.seq===String(Number(after.seq)+1) &&
              after.digest===row.prev,'broken source chain')
            verifyWire(row,wireText(row))
            const idx=Number(row.act.slice(6))
            assert(Number.isSafeInteger(idx) && idx>=0 && idx<offered,'unoffered action')
            await waiting.get(idx)
            const receipt=receiptFor.get(idx)
            assert(receipt && typeof receipt.receipt==='string','unconfirmed action')
            const cmd=command(idx,ids)
            checkReceipt(row,JSON.parse(receipt.receipt),cmd,space)
            const skew=Math.max(0,Number(receipt.sentUTC)-row.ts,row.ts-Number(receipt.receivedUTC))
            meters.maxClockSkewLowerBoundMs=Math.max(meters.maxClockSkewLowerBoundMs,skew)
            const {id,type,deleted,data,content,h}=row
            after=position(row)
            docs.set(id,{...after,id,type,deleted,data,content,h})
            if (deleted) {
              const links=[...edges.values()].filter(e=>e.id===id && !e.deleted).map(e=>e.ref).sort()
              assert.deepEqual(row.rels.map(e=>e.ref).sort(),links,'incomplete unlink')
              assert(row.rels.every(e=>e.deleted===1 && e.verb==='about'))
            }
            for (const {verb,ref,deleted} of row.rels) {
              edges.set(JSON.stringify([id,verb,ref]),{...after,id,type,verb,ref,deleted})
            }
            assert.equal(span('source',()=>sourceRow.run(end.owner,Number(row.seq),row.digest,idx,row.ts,observed,observedUTC)).changes,1,
              'repeated or conflicting source evidence')
            audited++
          }
        }
        assert.deepEqual(after,end,'source position or digest')
        heads.set(end.owner,end)
      }
    }

    async function capture(recheck:boolean) {
      guard()
      meters.archiveLists++
      const names=await t.archive.list()
      assert.equal(new Set(names).size,names.length,'duplicate archive listing')
      assert(names.length<=65536,'archive object limit')
      const count=stored.size
      let old=0
      for (const key of names) {
        const prior=stored.get(key)
        if (prior) old++
        if (prior && !recheck) continue
        guard()
        meters.archiveReads++
        const bytes=await t.archive.read(key)
        const {at:seen,utc:seenUTC}=sample()
        meters.archiveBytes+=bytes.byteLength
        assert(meters.archiveBytes<=fixed.maxArchiveBytes,'archive byte limit')
        const hash=digest(bytes)
        if (prior) assert.equal(hash,prior,'archive changed after publication')
        const accept=(row:Version,raw:string,at:number,utc:number)=>{
          const route=heads.get(row.owner)
          const seq=Number(row.seq)
          assert(route && sameRoute(route,row) && seq>0 && seq<=offered && String(seq)===row.seq,'unexpected sink source')
          if (!span('sink',()=>sinkRow.run(row.owner,seq,row.digest,raw,at,utc)).changes) {
            const duplicate=db.prepare('SELECT raw FROM journal WHERE owner=? AND seq=?').get(row.owner,seq)
            assert.equal(duplicate?.raw,raw,'conflicting sink replay')
            meters.duplicates++
          }
        }
        if (t.readSegment) {
          for (const notice of notices(bytes)) {
            assert(meters.archiveBytes+notice.bytes<=fixed.maxArchiveBytes,'segment byte limit')
            guard()
            meters.segmentReads++
            const body=await t.readSegment(notice.sha)
            const {at:received,utc:receivedUTC}=sample()
            meters.segmentReadBytes+=body.byteLength
            meters.archiveBytes+=body.byteLength
            for (const {row,raw} of segmentRows(notice,body)) if (!prior) {
              verifyWire(row,raw)
              accept(row,raw,received,receivedUTC)
            }
            record('segment',{key,notice,received,receivedUTC,recheck})
          }
        } else if (!prior) {
          const group:{row:Version,raw:string}[]=[]
          const flush=()=>{
            adjacent(()=>{for(const {row,raw} of group) accept(row,raw,seen,seenUTC)})
            group.length=0
          }
          for(const item of decode(key,bytes,fixed)) {
            group.push(item)
            if(group.length===64) flush()
          }
          if(group.length) flush()
        }
        if (prior) continue
        span('object',()=>newFile.run(key,hash,bytes.byteLength,seen,seenUTC))
        stored.set(key,hash)
      }
      assert.equal(old,count,'sink lost a previously observed object')
    }

    async function pulse(final:boolean) {
      const began=now()
      const inject=!final && interrupted===null && began>=start+seconds*500
      const repairing=interrupted!==null && recovered===null
      const compact=final || repairing || inject || (cuts+1)%fixed.compactEvery===0
      const reverse=compact || (cuts+1)%fixed.deferredReverseEvery!==0
      let target:Pin
      const publishedEnd=witness?.begin('publish')
      try {
        target=await callsync({compact,reverse,repair:fixed.format==='local' || repairing || final,failBeforeHead:inject},final?'drain':'poll')
      } catch (e) {
        publishedEnd?.()
        if (reason(e).includes('missing sink intervals')) {
          meters.waits++
          record('sink-lag',{began,final,...inventoryProof()})
          return false
        }
        if (!inject || !reason(e).includes('injected_publication_failure')) throw e
        interrupted=now()
        beforeInterruption=accepted
        assert(pin)
        const {a}=await query(requests[0],pin,true)
        assert.equal(evidence(a.rows),truth()[0],'interrupted cut changed')
        record('interruption',{began,previous:pin.commit,offered,accepted,...inventoryProof()})
        return false
      }
      publishedEnd?.()
      assert(!inject,'fault injection disabled')
      const published=now()
      const outstanding=offered-target.heads.reduce((n,h)=>n+Number(h.seq),0)
      assert(outstanding>=0)
      meters.maxPending=Math.max(meters.maxPending,outstanding)
      const progress=(published-start)/(seconds*1000)
      const q=progress>=.1 && progress<.35 ? quarters[0] : progress>=.65 && progress<.9 ? quarters[1] : null
      if (q && !final) { q.samples++; q.sum+=outstanding }
      const finishRead=witness?.begin('query')
      const reads=await readCut(target).finally(()=>finishRead?.())
      const {received:observed,utc:observedUTC}=reads.reduce((a,b)=>a.received>b.received?a:b)
      const verifyStart=now()
      const proof=reads.map(r=>evidence(r.a.rows))
      const finishHistory=witness?.begin('history')
      await history(target,observed,observedUTC).finally(()=>finishHistory?.())
      assert.deepEqual(proof,truth(),'timed answer mismatch')
      const delta=audited-queryable
      queryable=audited
      if (delta>0) fill??=observed-start
      pin=target
      if (compact) meters.compactions++
      cuts++
      meters.lastReverseTail=Math.max(...reads.map(r=>r.a.stats.pendingFiles))
      if (repairing && !final && delta>0 && accepted>beforeInterruption) recovered=observed
      const finishCapture=witness?.begin('capture')
      await capture(false).finally(()=>finishCapture?.())
      let confirmation:{at:number,heads:Head[]}|undefined
      if (t.journal && (joint || final)) {
        const checked=await states()
        for (const {audited} of checked)
          assert.deepEqual(audited,target.heads.find(h=>h.owner===audited.owner),'managed sweep behind frozen head')
        confirmation={at:now(),heads:checked.map(s=>s.audited)}
        meters.maxAuditDelayMs=Math.max(meters.maxAuditDelayMs,confirmation.at-lastManaged)
        lastManaged=began
      }
      observe()
      meters.observerMs+=now()-verifyStart
      record('cut',{began,published,observed,observedUTC,target,proof,compact,reverse,repairing,final,delta,confirmation,
        pending:outstanding,offered,accepted,audited,stats:reads.map(r=>r.a.stats),...inventoryProof()})
      return true
    }

    const stop=new AbortController()
    async function consume() {
      let due=start+fixed.intervalMs
      while (!stop.signal.aborted && !failures.length) {
        try { await sleep(Math.max(0,due-now()),undefined,{signal:stop.signal}) }
        catch(e) { if (stop.signal.aborted) break; throw e }
        if (failures.length) break
        const observer=meters.observerMs
        await pulse(false)
        due+=fixed.intervalMs
        const done=now()
        const verification=meters.observerMs-observer
        while (due<done) {
          if (due>=done-verification) meters.observerMisses++
          meters.missedTicks++
          due+=fixed.intervalMs
        }
      }
    }
    try {
      record('configuration',{id:t.id,revision:t.revision,campaignId:t.campaignId,variant:t.variant,rate,scope,fixed})
      const before=await states()
      for (const [i,s] of before.entries()) {
        assert.equal(s.receipts,0,'nonempty prior trial')
        assert.equal(s.committed.owner,space.owners[i])
        assert.deepEqual(identity(s.committed),scope)
        assert.deepEqual(s.committed,startAt(s.committed))
        heads.set(s.committed.owner,s.committed)
      }
      await deny()
      pin=await callsync({compact:false,reverse:true,repair:false},'warmup')
      await history(pin,now(),Date.now())
      assert.equal((await query(requests[3],pin)).a.rows.length,0)
      await capture(false)
      stage='offer'
      start=now()
      record('offer',{start,...inventoryProof()})
      lastManaged=start
      if (t.receipt) trigger=new PublicationTrigger({intervalMs:fixed.intervalMs,coalesceMs:t.coalesceMs,poll:async()=>{
        if (failures.length) return
        const began=now(),observer=meters.observerMs
        await pulse(false)
        const elapsed=now()-began,verification=meters.observerMs-observer
        meters.observerMisses+=Math.floor(elapsed/fixed.intervalMs)-Math.floor(Math.max(0,elapsed-verification)/fixed.intervalMs)
      }})
      const consumer=(trigger?.done??consume()).catch(e=>fail('consumer',e))
      try {
        for (let i=0;i<planned && !failures.length;i++) {
          const due=start+i*1000/rate
          if (due>now()) await sleep(Math.ceil(due-now()))
          if (failures.length) break
          assert(active.size<fixed.maxInflight,'generator in-flight limit')
          const submitted=now()
          meters.maxSchedulingLagMs=Math.max(meters.maxSchedulingLagMs,submitted-due)
          adjacent(()=>{
            observe()
            offered++
            span('arrival',()=>rememberArrival.run(i,due,submitted))
          })
          const id=ids[i%ids.length]
          const task=(tail.get(id)??Promise.resolve()).then(()=>submit(i,submitted)).catch(e=>{
            fail('mutation',e)
            rememberError.run(reason(e),i)
          })
          tail.set(id,task)
          active.add(task)
          waiting.set(i,task)
          meters.maxInFlight=Math.max(meters.maxInFlight,active.size)
          meters.maxOutstanding=Math.max(meters.maxOutstanding,offered-queryable)
          void task.then(()=>{active.delete(task);waiting.delete(i)})
        }
        if (!failures.length) await sleep(Math.max(0,start+seconds*1000-now()))
      } catch(e) { fail(stage,e) }
      finally {
        offerEnd=now()
        await Promise.allSettled(active)
        stop.abort()
        if (trigger) void trigger.close()
        await consumer
        if (trigger) {
          const {receiptPolls,watchdogPolls,observations,coalesced,missedTicks}=trigger.stats
          Object.assign(meters,{receiptPolls,watchdogPolls,hints:observations,mergedHints:coalesced,missedTicks})
        }
      }
      stage='drain'
      const deadline=now()+fixed.pendingBudgetMs
      // Give the last offers the same chance at an ordinary publication as
      // the preceding cuts. A strict drain still has to cover every sink row.
      if (fixed.format==='pipeline' && interrupted!==null && !failures.length) await pulse(false)
      while (!(await pulse(true))) {
        assert(now()<deadline,'drain timeout')
        await sleep(fixed.intervalMs)
      }
      drained=now()
      stage='debt'
      const end=await states()
      authoritative=end.reduce((n,s)=>n+Number(s.committed.seq),0)
      finalPending=end.reduce((n,s)=>n+s.pending,0)
      assert.equal(authoritative,audited,'unobserved commits')
      assert.equal(finalPending,0,'pending writes')
      for (const s of end) {
        assert.deepEqual(s.committed,heads.get(s.committed.owner))
        assert.deepEqual(s.audited,s.committed)
        assert.deepEqual(s.delivered,s.committed)
        assert.deepEqual(s.published,s.committed)
        assert.equal(s.receipts,Number(s.committed.seq))
      }
      assert.equal(meters.lastReverseTail,0,'unindexed reverse tail')
      await deny()
      stage='sink recheck'
      await capture(true)
      const incomplete=db.prepare('SELECT count(*) n FROM journal WHERE idx IS NULL OR raw IS NULL').get()!
      assert.equal(incomplete.n,0,'incomplete sink or unknown action')
      stage='replay'
      replayProof=await replay(db,pin!,requests,truth())
      assert.equal(replayProof.count,authoritative)
      assert.equal(queryable,accepted)
      assert.equal(accepted,authoritative)
    } catch (e) {
      fail(stage,e)
      if (authoritative===null && stage!=='warmup') {
        try {
          const end=await states()
          authoritative=end.reduce((n,s)=>n+Number(s.committed.seq),0)
          finalPending=end.reduce((n,s)=>n+s.pending,0)
        } catch(error) { fail('failure audit',error) }
      }
    } finally { delays.disable() }

    const spans=db.prepare(`SELECT MAX(MAX(
      ABS((receivedUTC-sentUTC)-(received-sent)),
      ABS((queryUTC-sentUTC)-(queryMs-sent)),
      ABS((seenUTC-sentUTC)-(seen-sent)))) AS drift
      FROM journal JOIN arrivals USING(idx)`).get()
    meters.maxClockDriftMs=Math.max(meters.maxClockDriftMs,Number(spans?.drift??0))
    const timings={
      commitToQuery:distribution(db,'queryUTC-commitMs'),
      responseToQuery:distribution(db,'queryMs-received'),
      dispatchToQuery:distribution(db,'queryMs-sent'),
      arrivalToQuery:distribution(db,'queryMs-due'),
      pending:distribution(db,'max(coalesce(seenUTC,'+Date.now()+'),queryUTC)-commitMs'),
      commitToSink:distribution(db,'seenUTC-commitMs'),
    }
    const verified=Number(db.prepare('SELECT count(*) AS n FROM journal WHERE raw IS NOT NULL AND idx IS NOT NULL').get()!.n)
    const exact=!!replayProof && offered===accepted && !failures.some(f=>f.stage==='mutation') && accepted===authoritative && verified===accepted && queryable===accepted
    const p99Ms=timings.commitToQuery.p99
    const oldestPendingMs=timings.pending.max
    const recoveredUnderLoad=!!(interrupted && recovered && recovered<offerEnd)
    if(witness && maxDispatchQueueMs>fixed.maxSchedulingLagMs) fail('offer','dispatch missed queue budget')
    const generatorLimited=meters.maxSchedulingLagMs>fixed.maxSchedulingLagMs ||
      meters.maxQueuedMs>fixed.maxSchedulingLagMs || failures.some(f=>f.stage==='offer')
    observe()
    const clockUncertain=meters.maxClockDriftMs>fixed.maxClockDriftMs ||
      meters.maxClockSkewLowerBoundMs>5 || (p99Ms!==null && p99Ms<=0)
    if (generatorLimited) fail('generator','arrival or dispatch slip')
    if (clockUncertain) fail('clock','unreliable commit clock')
    if (!recoveredUnderLoad) fail('interruption','no verified recovery during open-loop writes')
    if (p99Ms!==null && p99Ms>fixed.p99BudgetMs) fail('freshness','p99 exceeded')
    if (meters.maxAuditDelayMs>fixed.pendingBudgetMs) fail('audit age','managed confirmation interval exceeded')
    if (oldestPendingMs!==null && oldestPendingMs>fixed.pendingBudgetMs) fail('freshness','oldest pending exceeded')
    const observerLimited=meters.observerMisses>Math.max(1,.01*(cuts+meters.missedTicks))
    if (observerLimited) fail('observer','verifier caused more than 1% of polls to be missed')
    const stalls=await witness?.close()
    witness=undefined // terminal result itself is outside the measured spans
    if(stalls) assert.equal(stalls.unfinished,0,'incomplete stall evidence')
    const activeMs=now()-wall
    const windowSeconds=seconds+fixed.reserveSeconds
    if (fixed.reserveSeconds && activeMs>windowSeconds*1000) fail('window','verification exceeded reserved time')
    const averages=quarters.map(q=>q.samples ? q.sum/q.samples : null)
    const stableTrend=seconds<3600 || (averages[0]!==null && averages[1]!==null &&
      averages[1]<=averages[0]+Math.max(1,rate*fixed.intervalMs/1000))
    if (!stableTrend) fail('backlog','steady-state outstanding work grew by over a poll batch')
    const backlogStable=exact && meters.maxAuditDelayMs<=fixed.pendingBudgetMs && stableTrend && finalPending===0 && meters.lastReverseTail===0 &&
      oldestPendingMs!==null && oldestPendingMs<=fixed.pendingBudgetMs && meters.compactions>=2
    const pass=exact && backlogStable && !failures.length && verified===planned && offered===planned
    const rejected=failures.some(f=>f.stage==='mutation' && f.message==='backlog_full')
    const capacityFailure=!pass && !generatorLimited && !clockUncertain && !observerLimited &&
      failures.length>0 && exact && failures.every(f=>f.stage==='freshness' ||
        (rejected && (f.stage==='interruption' || (f.stage==='mutation' && f.message==='backlog_full'))))
    // An admitted hour has the same fixed wall budget on both arms. Idle time
    // after replay stays inside the billing window, never increasing throughput.
    if (pass && fixed.reserveSeconds) await sleep(Math.max(0,windowSeconds*1000-activeMs))
    const elapsedMs=now()-wall
    const result={
      id:t.id,campaignId:t.campaignId,variant:t.variant,revision:t.revision,
      ...(t.inventory && {inventory:{mono,stats:t.inventory.stats()}}),
      startedAt:new Date(wall).toISOString(),fixed,workloadHash:digest(JSON.stringify(fixed)),
      transport:t.readSegment?'sealed':fixed.format,rate,seconds,windowSeconds,planned,offered,accepted,committed:authoritative,audited,
      sinkVerified:verified,queryable,verified:exact?verified:0,exact,backlogStable,pass,capacityFailure,
      generatorLimited,observerLimited,clockUncertain,finalPending,p99Ms,averages,stableTrend,oldestPendingMs,timings,meters,
      observedVerifiedPerSecond:exact ? 1000*verified/elapsedMs : 0,
      warmupMs:start-wall,fillMs:fill,offerMs:offerEnd-start,drainMs:drained && drained-offerEnd,
      verificationMs:drained && wall+activeMs-drained,activeMs,elapsedMs,cuts,interrupted,recovered,recoveredUnderLoad,
      ...(stalls && {stalls,maxDispatchQueueMs}),replay:replayProof,observerProcessCpuMicros:process.cpuUsage(cpu),eventLoopP99Ms:delays.percentile(99)/1e6,
      evidencePath:t.evidencePath,failures,scored:false,
    }
    record('result',result)
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    return {...result,evidenceBytes:statSync(t.evidencePath).size}
  } finally { try { db.close() } finally { await witness?.close() } }
}

export type Result=Awaited<ReturnType<typeof runTrial>>
export const categories=['sourceSQL','projectorSQL','requests','duration','cpu','storage','delivery',
  'verification','reads','retries','compaction','retainedHistory','recovery'] as const
export interface Invoice {
  runId:string
  recoveryHours:number
  charges:{
    meter:string
    covers:(typeof categories[number])[]
    unit:string
    quantity:number
    usdPerUnit:number
    priceSource:string
    measurementSource:string
  }[]
}

// One metered charge can cover several stages, e.g. all Worker requests
// include retries. Repeating the same charge would inflate the denominator.
export function price(invoice:Invoice) {
  const meters=new Set<string>()
  const accounted=new Set<string>()
  const prices=[] as unknown[]
  let usd=0
  assert(invoice.runId && invoice.recoveryHours>0,'missing cost boundary')
  for (const line of [...invoice.charges].sort((a,b)=>a.meter<b.meter?-1:a.meter>b.meter?1:0)) {
    const {meter,covers,unit,quantity,usdPerUnit,priceSource,measurementSource}=line
    assert(meter.trim() && !meters.has(meter),'duplicate or unnamed billing meter')
    meters.add(meter)
    assert(unit.trim() && priceSource.trim() && measurementSource.trim(),'cost evidence missing')
    assert(Number.isFinite(quantity) && quantity>=0 && Number.isFinite(usdPerUnit) && usdPerUnit>=0,'invalid cost')
    assert(covers.length,'missing category')
    for (const category of covers) {
      assert(categories.includes(category),'unknown cost category')
      accounted.add(category)
    }
    prices.push([meter,[...new Set(covers)].sort(),unit,usdPerUnit,priceSource])
    usd+=quantity*usdPerUnit
  }
  assert(categories.every(k=>accounted.has(k)),'incomplete cost boundary')
  assert(usd>0 && Number.isFinite(usd),'invalid measured spend')
  return {usd,pricesHash:digest(JSON.stringify(prices))}
}

function retained(result:Result) {
  const {evidenceBytes,...saved}=result
  assert(evidenceBytes===statSync(result.evidencePath).size,'evidence file changed')
  const db=new DatabaseSync(result.evidencePath,{readOnly:true})
  try {
    const row=db.prepare("SELECT value FROM events WHERE kind='result'").get()
    assert.equal(row?.value,JSON.stringify(saved),'unmatched run summary')
    const count=db.prepare('SELECT count(*) n FROM journal WHERE raw IS NOT NULL AND idx IS NOT NULL').get()
    assert.equal(count!.n,result.sinkVerified,'missing retained rows')
  } finally { db.close() }
}

// This is an evidence gate before handoff/score.ts. A client-visible timing
// alone cannot certify synchronization between the owner clock and observer.
export function arm(capacity:Result, higher:Result, matched:Result, invoice:Invoice,
  clock:{source:string,errorBoundMs:number}) {
  const {fixed,campaignId,variant,workloadHash}=capacity
  const runs=[capacity,higher,matched]
  assert(fixed.offerSeconds>=3600,'requires an hour of offered load')
  assert(new Set(runs.map(r=>r.id)).size===3,'reused run')
  assert(clock.source.trim() && Number.isFinite(clock.errorBoundMs) && clock.errorBoundMs>=0,'clock evidence')
  for (const run of runs) {
    assert(run.campaignId===campaignId && run.variant===variant && run.workloadHash===workloadHash &&
      run.workloadHash===digest(JSON.stringify(run.fixed)) && JSON.stringify(run.revision)===JSON.stringify(capacity.revision),
      'unmatched workload or build')
    assert(!run.clockUncertain && clock.errorBoundMs>=run.meters.maxClockSkewLowerBoundMs,'unreliable source clock')
    retained(run)
  }
  const i=fixed.ramp.indexOf(capacity.rate)
  assert(i>=0 && fixed.ramp[i+1]===higher.rate && higher.capacityFailure,'missing next failed capacity step')
  assert(higher.failures.some(f=>f.stage==='mutation' && f.message==='backlog_full') ||
    (higher.p99Ms??0)-clock.errorBoundMs>fixed.p99BudgetMs ||
    (higher.oldestPendingMs??0)-clock.errorBoundMs>fixed.pendingBudgetMs,'uncertain higher-rate failure')
  assert(matched.rate<=capacity.rate && invoice.runId===matched.id &&
    invoice.recoveryHours===fixed.recoveryHours,'unmatched invoice or load')
  const point=(r:Result)=>{
    assert(r.pass && r.verified===r.planned && r.verified===r.offered && r.exact && r.backlogStable &&
      r.elapsedMs>=r.windowSeconds*1000-5 && r.activeMs<=r.windowSeconds*1000,'incomplete point')
    assert(r.p99Ms!==null && r.p99Ms>clock.errorBoundMs &&
      r.p99Ms+clock.errorBoundMs<=fixed.p99BudgetMs && r.oldestPendingMs!==null &&
      r.oldestPendingMs+clock.errorBoundMs<=fixed.pendingBudgetMs,'freshness uncertainty')
    return {runId:r.id,startedAt:r.startedAt,seconds:r.windowSeconds,offered:r.offered,verified:r.verified,
      exact:r.exact,backlogStable:r.backlogStable,p99Ms:r.p99Ms,oldestPendingMs:r.oldestPendingMs}
  }
  const {usd,pricesHash}=price(invoice)
  return {campaignId,variant,pricesHash,workloadHash,recoveryHours:fixed.recoveryHours,
    p99BudgetMs:fixed.p99BudgetMs,pendingBudgetMs:fixed.pendingBudgetMs,
    capacity:{...point(capacity),higherRateFailed:true},
    matched:{...point(matched),costBoundary:'all-in-marginal-v1' as const,usd},
    evidence:{higherRunId:higher.id,clock}}
}
