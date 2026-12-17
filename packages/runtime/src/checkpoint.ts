import {canonical,routeKey,scopeKey,sha256,type Head,type Scope} from 'digital-objects/durable-contract'
import type {Env} from './worker.ts'
import type {Pin} from './projection/model.ts'
import {latest} from './projection/audit.ts'
import {Files} from './projection/files.ts'

// Checkpoints only shorten verification. They confer no authority to move a source position.
// Both the previously published commit AND every underlying file identity must still match.
interface Checkpoint {
  commit:string
  inventory:[string,string][]
  revisit?:string[]
  digest:string
}
export interface Scan {
  prior: Map<string,Head>
  skip: Set<string>
  inventory:Map<string,string>
  cacheable:boolean
  save(pin:Pin):Promise<void>
}

export async function checkpoint(env:Env, scope:Scope, heads:Head[]):Promise<Scan> {
  const inventory=new Map<string,string>()
  if (env.ARCHIVE) {
    const list=await env.ARCHIVE.fetch('https://archive.local/inventory')
    if (!list.ok) throw Error('unavailable: archive checksum')
    for (const key of await list.json() as string[]) inventory.set(key,key)
  } else {
    const page=await env.INDEX.list({prefix:'inbox/',limit:1000})
    if (page.truncated) throw Error('archive_budget')
    for (const f of page.objects) inventory.set(f.key,canonical([f.version,f.etag,f.size]))
  }
  const root='audit/'+sha256(canonical(['checkpoint-v1',scopeKey(scope)]))+'.json'
  const prior=new Map<string,Head>()
  const skip=new Set<string>()
  const files=new Files(env.INDEX)
  const cached=await files.metadata<Checkpoint>(root)
  if (cached) {
    const {commit,inventory:entries,digest,revisit}=cached.value
    if (sha256(canonical(revisit ? [commit,entries,revisit] : [commit,entries]))!==digest) throw Error('invalid_checkpoint')
    const tip=await latest(files,scope)
    if (tip?.value.commit===commit && entries.every(([k,v])=>inventory.get(k)===v) &&
      tip.value.heads.length===heads.length && heads.every(h=>tip.value.heads.some(p=>
        routeKey(p)===routeKey(h) && BigInt(h.seq)>=BigInt(p.seq)))) {
      for (const head of tip.value.heads) prior.set(head.owner,head)
      for (const [key] of entries) skip.add(key)
      for (const key of revisit??[]) skip.delete(key)
    }
  }
  return {prior,skip,inventory,cacheable:true,
    async save(this:Scan,pin:Pin) {
      if (cached?.value.commit===pin.commit && inventory.size===skip.size) return
      const entries=[...inventory]
      // Mixed future/late batches are needed again. Retain their identities
      // as evidence for any included rows, but never skip them on the next pass.
      const revisit=this.cacheable ? [] : entries.map(([key])=>key).filter(key=>!skip.has(key))
      const digest=sha256(canonical([pin.commit,entries,revisit]))
      // Losing this optional CAS leaves a stale checkpoint. Next sync checks the head again.
      await env.INDEX.put(root,JSON.stringify({commit:pin.commit,inventory:entries,revisit,digest}),
        {onlyIf:cached ? {etagMatches:cached.etag} : {etagDoesNotMatch:'*'}})
    }}
}
