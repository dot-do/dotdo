import {Files} from './projection/files.ts'
import {latest,head as position} from './projection/audit.ts'
import {sendSealed,expandSealed,sealedMeter} from './sealed.ts'
import {canonical,sha256,routeKey,scopeKey,ZERO,type Version,type Head} from 'digital-objects/durable-contract'
import type {Env} from './worker.ts'
import type {Space} from './definition.ts'
import {identity} from './definition.ts'
import {registry,resolveOwner} from './registry.ts'
import {projectors} from './projection/distributed.ts'
import {Projection, type PublishOptions, type ProjectionMeter} from './projection/index.ts'

import {checkpoint,type Scan} from './checkpoint.ts'
import {decode} from './decode.ts'
export async function deliver(env:Env,rows:Version[]) {
  if (env.DEFINITION.transport==='sealed') {
    if (!env.STREAM || env.ARCHIVE) throw Error('private_stream_required')
    await sendSealed(env.INDEX,env.STREAM,rows)
    return
  }
  if (env.DEFINITION.transport==='direct') {
    const raw=rows.map(canonical).join('\n')+'\n'
    const hash=sha256(raw)
    await new Files(env.INDEX).immutable('direct/'+hash+'.ndjson',raw,hash)
  }
  if (env.ARCHIVE) {
    const r = await env.ARCHIVE.fetch('https://archive.local/batches',{method:'POST',body:rows.map(canonical).join('\n')+'\n'})
    if (!r.ok) throw Error('delivery_failed')
  } else if (env.STREAM) {
    await env.STREAM.send(rows.map(row=>({payload:canonical(row)})))
  } else throw Error('sink_unavailable')
}

// Bounded pilot scan. Never claim a cut from a partial list, unparseable file or send response.
async function* batches(env:Env,scan?:Scan,direct=false) {
  let bytes = 0
  if (direct) {
    const page=await env.INDEX.list({prefix:'direct/',limit:512})
    if (page.truncated) throw Error('archive_budget')
    for (const f of page.objects) {
      if ((bytes+=f.size)>16<<20) throw Error('archive_budget')
      const object=await env.INDEX.get(f.key,{onlyIf:{etagMatches:f.etag}})
      if (!object || !('body' in object) || object.version!==f.version) throw Error('unavailable: missing direct bytes')
      const raw=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(await object.arrayBuffer())
      if (f.key!=='direct/'+sha256(raw)+'.ndjson') throw Error('invalid_direct_segment')
      yield decode(raw,false)
    }
    return
  }
  if (env.ARCHIVE) {
    const files = scan ? [...scan.inventory.keys()].filter(k=>!scan.skip.has(k)) :
      await env.ARCHIVE.fetch('https://archive.local/batches').then(async list=>{
        if (!list.ok) throw Error('unavailable: archive listing')
        return list.json() as Promise<string[]>
      })
    if (files.length>8192) throw Error('archive_budget')
    for (let i=0;i<files.length;i+=32) {
      const r = await env.ARCHIVE.fetch('https://archive.local/read',{method:'POST',body:JSON.stringify(files.slice(i,i+32))})
      if (r.status===413) throw Error('archive_budget')
      if (!r.ok) throw Error('unavailable: archive checksum')
      const data = await r.arrayBuffer()
      if ((bytes+=data.byteLength)>16*1024*1024) throw Error('archive_budget')
      const text = new TextDecoder('utf-8',{fatal:true}).decode(data)
      yield decode(text,false)
    }
    return
  }
  const files = scan ? [...scan.inventory].filter(([key])=>!scan.skip.has(key)).map(([key,signature])=>{
    const [version,etag,size]=JSON.parse(signature)
    return {key,version,etag,size}
  }) : await env.INDEX.list({prefix:'inbox/',limit:512}).then(page=>{
    if (page.truncated) throw Error('archive_budget')
    return page.objects
  })
  const segments=sealedMeter()
  if (files.length>512) throw Error('archive_budget')
  for (const file of files) {
    if (file.size>8*1024*1024) throw Error('archive_budget')
    const object = await env.INDEX.get(file.key,{onlyIf:{etagMatches:file.etag}})
    if (!object || object.version!==file.version || !('body' in object)) throw Error('unavailable: missing sink bytes')
    const stream = file.key.endsWith('.gz') ? object.body.pipeThrough(new DecompressionStream('gzip')) : object.body
    const reader = stream.getReader()
    const decoder = new TextDecoder('utf-8',{fatal:true})
    let text = ''
    while (true) {
      const {done,value} = await reader.read()
      if (done) break
      if ((bytes+=value.length)>16*1024*1024) {
        await reader.cancel()
        throw Error('archive_budget')
      }
      text+=decoder.decode(value,{stream:true})
    }
    text+=decoder.decode()
    yield env.DEFINITION.transport==='sealed' ? await expandSealed(env.INDEX,text,segments) : decode(text,true)
  }
}
async function collect(env:Env,space:Space,heads:Head[],direct=false) {
  const scan=env.DEFINITION.intake==='checkpoint' ? await checkpoint(env,space,heads) : undefined
  const roster = new Map(heads.map(h=>[h.owner,h]))
  const rows = new Map(heads.map(h=>[h.owner,new Map<string,Version>()]))
  for await (const batch of batches(env,scan,direct)) {
    for (const row of batch) {
      if (scopeKey(row)!==scopeKey(space)) continue
      const head = roster.get(row.owner)
      if (!head) throw Error('unregistered_owner')
      if (row.gen<head.gen) continue
      if (routeKey(row)!==routeKey(head)) throw Error('fenced')
      if (BigInt(row.seq)>BigInt(head.seq)) {
        if (scan) scan.cacheable=false
        continue // committed after this audit began
      }
      const source = rows.get(row.owner)!
      if (source.has(row.seq) && source.get(row.seq)!.digest!==row.digest) throw Error('conflicting_replay')
      source.set(row.seq,row)
    }
  }
  const accepted:Version[] = []
  const gaps: {head:Head,after:string,count:number}[] = []
  for (const head of heads) {
    const source = rows.get(head.owner)!
    const prior=scan?.prior.get(head.owner)
    let prev=prior?.digest ?? ZERO
    const offset=BigInt(prior?.seq ?? '0')
    // Replayed old rows in newly discovered files still need the projection proof.
    for (const row of source.values()) if (BigInt(row.seq)<=offset) accepted.push(row)
    const length=BigInt(head.seq)-offset
    if (length>32_768n) throw Error('archive_budget')
    for (let i=offset+1n;i<=BigInt(head.seq);i++) {
      const row = source.get(String(i))
      if (!row) {
        const after=i-1n
        while (i<BigInt(head.seq) && !source.has(String(i+1n)) && i-after<100n) i++
        gaps.push({head,after:String(after),count:Number(i-after)})
        continue
      }
      if (!gaps.length && row.prev!==prev) throw Error('conflicting_replay')
      accepted.push(row)
      prev=row.digest
    }
    if (!gaps.length && prev!==head.digest) throw Error('conflicting_replay')
  }
  return {accepted,gaps,scan}
}

// Pull an authenticated suffix from the owner without a second R2 log.
// The managed stream and its independent audit are still mandatory. No
// delivered or audited watermark moves on this path.
async function readJournal(env:Env,space:Space,sources:Awaited<ReturnType<typeof resolveOwner>>[],ceiling?:Head[]) {
  const prior=(await latest(new Files(env.INDEX),space))?.value.heads
  const heads:Head[]=[]
  const accepted:Version[]=[]
  const width=4
  const limit=Math.min(128,Math.ceil(2048/sources.length))
  const encoder=new TextEncoder()
  let bytes=0
  for (let i=0;i<sources.length;i+=width) {
    const batch=await Promise.all(sources.slice(i,i+width).map(async ({route,stub},index)=>{
      const base=prior?.find(h=>routeKey(h)===routeKey(route)) ?? {...route,seq:'0',digest:ZERO}
      const upper=ceiling?.[i+index]
      if (upper && (routeKey(upper)!==routeKey(route) || BigInt(base.seq)>BigInt(upper.seq)))
        throw Error('unavailable: changed journal frontier')
      const size=upper?Math.min(limit,Number(BigInt(upper.seq)-BigInt(base.seq))):limit
      const rows=size>0 ? await stub.changes(route,base,size) : []
      const head=position(rows.at(-1)??base)
      if (upper && (BigInt(head.seq)>BigInt(upper.seq) || head.seq===upper.seq && head.digest!==upper.digest))
        throw Error('unavailable: inconsistent journal frontier')
      return {rows,head}
    }))
    for (const {rows,head} of batch) {
      if ((bytes+=encoder.encode(JSON.stringify(rows)).length)>16<<20) throw Error('journal_page_budget')
      heads.push(head)
      accepted.push(...rows)
    }
  }
  return {heads,accepted}
}

export async function sync(env:Env,space:Space,options:PublishOptions={},repair=true,restoreId?:string,
  onProjection?:(meter:ProjectionMeter)=>void,progressive=false,managed=false) {
  const sources = await Promise.all(space.owners.map(owner=>resolveOwner(env,space,owner,restoreId)))
  // Freeze the requested positions before delivery. Concurrent commits belong to a later cut.
  const early=progressive && !managed && !restoreId
  const transport=env.DEFINITION.transport
  const journal=early && transport==='journal' ? await readJournal(env,space,sources) : undefined
  let heads:Head[] = journal?.heads ?? await Promise.all(sources.map(async ({route,stub})=>{
    const head=await stub.head(route)
    await stub.sweep(route)
    return head
  }))
  const ceiling=heads
  const direct=early && transport==='direct'
  let {accepted,gaps,scan} = journal ? {accepted:journal.accepted,gaps:[],scan:undefined} : await collect(env,space,heads,direct)
  if (gaps.length && repair) {
    for (const {head,after,count} of gaps.slice(0,8)) {
      const {route,stub} = sources.find(s=>s.route.owner===head.owner)!
      let cursor=after
      for (let remaining=count;remaining>0;) {
        const batch = await stub.history(route,cursor,remaining)
        if (!batch.length || batch.length>remaining || batch.at(-1)!.seq!==String(BigInt(cursor)+BigInt(batch.length)))
          throw Error('unavailable: incomplete journal')
        await deliver(env,batch)
        remaining-=batch.length
        cursor=batch.at(-1)!.seq
      }
    }
    if (env.ARCHIVE) ({accepted,gaps,scan}=await collect(env,space,heads,direct))
  }
  if (gaps.length) {
    // Strict sync and restore require their original frontier. Background
    // progress may select the last *complete* prefix of each owner instead.
    // Authenticate that boundary against SQLite, never against the sink alone.
    if (!progressive || restoreId) throw Error('unavailable: missing sink intervals')
    const ends=new Map<string,bigint>()
    heads=await Promise.all(heads.map(async (h,i)=>{
      const first=gaps.find(g=>g.head.owner===h.owner)
      if (!first) return h
      const limit=BigInt(first.after)
      ends.set(h.owner,limit)
      if (!limit) return {...h,seq:'0',digest:ZERO}
      const {stub,route}=sources[i]
      const [terminal]=await stub.history(route,String(limit-1n),1)
      if (!terminal || routeKey(terminal)!==routeKey(h) || terminal.seq!==first.after)
        throw Error('unavailable: incomplete journal')
      return {...h,seq:first.after,digest:terminal.digest}
    }))
    accepted=accepted.filter(row=>{
      const end=ends.get(row.owner)
      if (end===undefined || BigInt(row.seq)<=end) return true
      // Never mark a partially consumed file as covered by the checkpoint.
      if (scan) scan.cacheable=false
      return false
    })
  }
  const count=env.DEFINITION.projectors
  if (count && !env.PROJECTORS) throw Error('missing_projectors')
  const pool=count ? projectors(env.PROJECTORS!,count) : undefined
  const verified=heads
  const joint=managed && progressive && !restoreId && transport==='journal' && !!scan
  if (joint) {
    // A roll can arrive on every poll. Verify the managed range and pull
    // the journal suffix up to the original freeze in one head switch. Pass
    // overlaps unmodified so the independent replay checks see both copies.
    const suffix=await readJournal(env,space,sources,ceiling)
    accepted=accepted.concat(suffix.accepted)
    heads=heads.map((h,i)=>BigInt(suffix.heads[i].seq)>BigInt(h.seq)?suffix.heads[i]:h)
  } else if (managed && progressive && (transport==='direct'||transport==='journal')) {
    // The managed roll may trail a directly published cut. Replay each delivered
    // prefix through the same proof checks without moving the public head back.
    const previous=await latest(new Files(env.INDEX),space)
    heads=heads.map(h=>{
      const p=previous?.value.heads.find(v=>routeKey(v)===routeKey(h))
      return p && BigInt(p.seq)>BigInt(h.seq) ? p : h
    })
  }
  await registry(env).authorizePublish(space,heads,restoreId)
  const projection=new Projection(env.INDEX,{projectors:pool,buckets:env.DEFINITION.shards,
    overlap:env.DEFINITION.overlap,onProjection,parallelReads:env.DEFINITION.parallelReads})
  const pin = await projection.publish(identity(space),heads,accepted,options)
  await registry(env).recordPublished(space,pin,restoreId)
  if (scan) await scan.save(pin,verified)
  // Idempotent, monotone acks. A failed RPC is repaired by the next sync.
  for (let i=0;i<sources.length;i+=8) {
    await Promise.all(sources.slice(i,i+8).map(async ({stub,route})=>{
      const head = verified.find(h=>h.owner===route.owner)!
      // A direct read proves only publication. Keep the journal pending until
      // the independent managed sink is verified against the same positions.
      if (direct || journal) { await stub.publish(route,head); return }
      if (joint) {
        const published=heads.find(h=>h.owner===route.owner)!
        if (BigInt(published.seq)>BigInt(head.seq)) await stub.publish(route,published)
      }
      await stub.ack(route,head)
      await registry(env).observe(route,Date.now(),'audit',head)
    }))
  }
  return pin
}
