import {canonical,routeKey,scopeKey,ZERO,type Version,type Head} from 'digital-objects/durable-contract'
import type {Env} from './worker.ts'
import type {Space} from './definition.ts'
import {identity} from './definition.ts'
import {registry,resolveOwner} from './registry.ts'
import {Projection, type PublishOptions} from './projection/index.ts'

import {decode} from './decode.ts'
export async function deliver(env:Env,rows:Version[]) {
  if (env.ARCHIVE) {
    const r = await env.ARCHIVE.fetch('https://archive.local/batches',{method:'POST',body:rows.map(canonical).join('\n')+'\n'})
    if (!r.ok) throw Error('delivery_failed')
  } else if (env.STREAM) {
    await env.STREAM.send(rows.map(row=>({payload:canonical(row)})))
  } else throw Error('sink_unavailable')
}

// Bounded pilot scan. Never claim a cut from a partial list, unparseable file or send response.
async function* batches(env:Env) {
  let bytes = 0
  if (env.ARCHIVE) {
    const list = await env.ARCHIVE.fetch('https://archive.local/batches')
    if (!list.ok) throw Error('unavailable: archive listing')
    const files = await list.json() as string[]
    if (files.length>512) throw Error('archive_budget')
    for (const file of files) {
      const r = await env.ARCHIVE.fetch('https://archive.local/'+file)
      if (!r.ok) throw Error('unavailable: archive checksum')
      const text = await r.text()
      if ((bytes+=text.length)>16*1024*1024) throw Error('archive_budget')
      yield decode(text,false)
    }
    return
  }
  const files = await env.INDEX.list({prefix:'inbox/',limit:512})
  if (files.truncated) throw Error('archive_budget')
  for (const file of files.objects) {
    if (file.size>8*1024*1024) throw Error('archive_budget')
    const object = await env.INDEX.get(file.key,{onlyIf:{etagMatches:file.etag}})
    if (!object || !('body' in object)) throw Error('unavailable: missing sink bytes')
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
    yield decode(text+decoder.decode(),true)
  }
}
async function collect(env:Env,space:Space,heads:Head[]) {
  const roster = new Map(heads.map(h=>[h.owner,h]))
  const rows = new Map(heads.map(h=>[h.owner,new Map<string,Version>()]))
  for await (const batch of batches(env)) {
    for (const row of batch) {
      if (scopeKey(row)!==scopeKey(space)) continue
      const head = roster.get(row.owner)
      if (!head) throw Error('unregistered_owner')
      if (row.gen<head.gen) continue
      if (routeKey(row)!==routeKey(head)) throw Error('fenced')
      if (BigInt(row.seq)>BigInt(head.seq)) continue // committed after this audit began
      const source = rows.get(row.owner)!
      if (source.has(row.seq) && source.get(row.seq)!.digest!==row.digest) throw Error('conflicting_replay')
      source.set(row.seq,row)
    }
  }
  const accepted:Version[] = []
  const gaps: {head:Head,after:string,count:number}[] = []
  for (const head of heads) {
    const source = rows.get(head.owner)!
    let prev=ZERO
    if (BigInt(head.seq)>32_768n) throw Error('archive_budget')
    for (let i=1;i<=Number(head.seq);i++) {
      const row = source.get(String(i))
      if (!row) {
        const after=i-1
        while (i<Number(head.seq) && !source.has(String(i+1)) && i-after<100) i++
        gaps.push({head,after:String(after),count:i-after})
        continue
      }
      if (!gaps.length && row.prev!==prev) throw Error('conflicting_replay')
      accepted.push(row)
      prev=row.digest
    }
    if (!gaps.length && prev!==head.digest) throw Error('conflicting_replay')
  }
  return {accepted,gaps}
}

export async function sync(env:Env,space:Space,options:PublishOptions={},repair=true,restoreId?:string) {
  const sources = await Promise.all(space.owners.map(owner=>resolveOwner(env,space,owner,restoreId)))
  const heads = await Promise.all(sources.map(async ({route,stub})=>{
    await stub.sweep(route)
    return stub.head(route)
  }))
  let {accepted,gaps} = await collect(env,space,heads)
  if (gaps.length && repair) {
    for (const {head,after,count} of gaps.slice(0,8)) {
      const {route,stub} = sources.find(s=>s.route.owner===head.owner)!
      const batch = await stub.history(route,after,count)
      if (batch.length!==count) throw Error('unavailable: incomplete journal')
      await deliver(env,batch)
    }
    if (env.ARCHIVE) ({accepted,gaps}=await collect(env,space,heads))
  }
  if (gaps.length) throw Error('unavailable: missing sink intervals')
  await registry(env).authorizePublish(space,heads,restoreId)
  const pin = await new Projection(env.INDEX).publish(identity(space),heads,accepted,options)
  for (const {stub,route} of sources) {
    const head = pin.heads.find(h=>h.owner===route.owner)!
    await stub.ack(route,head)
    await registry(env).observe(route,Date.now(),'audit',head)
  }
  return pin
}
