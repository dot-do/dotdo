import {canonical,routeKey,scopeKey,ZERO,type Head,type Version} from 'digital-objects/durable-contract'
import {decode} from './decode.ts'
import {check} from './projection/model.ts'
import {readRoll} from './roll.ts'
import {expandSealed,sealedMeter,type SealedMeter} from './sealed.ts'
import type {Env} from './worker.ts'

type Retiring={expected:Head,verified:Version[]}
type Archive=Pick<Env,'ARCHIVE'|'INDEX'|'DEFINITION'>
export interface Growth {rows:number,raw:number,wrapped:number}
const byteLimit=16<<20
const budget=(ok:boolean)=>check(ok,'restore_archive_budget')
const present=(ok:boolean)=>check(ok,'restore_archive_unavailable')

// A route change invalidates the entire checkpoint. These are cold intake
// limits, including all files shared by other namespaces. Keep aligned with
// intake.batches, roll.readRoll and sealed.expandSealed. Allow one object per
// version for a sweep and one local repair or four hosted repair passes.
export function checkRoom(growth:Growth,local:boolean,files:number,bytes:number,sealed?:SealedMeter) {
  const copies=local ? 2 : 5
  const extra=copies*growth.rows
  const added=local ? growth.raw : sealed ? growth.rows*2048 : growth.wrapped
  budget(files+extra<=(local ? 8192 : 512) && bytes+copies*added<=byteLimit)
  if (sealed) budget(sealed.getAttempts+extra<=512 && sealed.expandedRows+extra<=32768 &&
    sealed.getBytes+copies*growth.raw<=byteLimit)
}

// No archive writes, checkpoint skips or acknowledgements. Revalidate
// contiguous current chains for the entire recovering roster. Keep only
// position digests, never the documents or receipts from other scopes.
async function inspect(env:Archive,heads:Head[],growth:Growth,retiring?:Retiring) {
  const scope=scopeKey(heads[0])
  const sources=new Map(heads.map(head=>[head.owner,{head,chain:new Map<string,Pick<Version,'digest'|'prev'>>()}]))
  for (const head of heads) budget(BigInt(head.seq)<=32768n)
  function accept(rows:Version[]) {
    for (const row of rows) {
      if (scopeKey(row)!==scope) continue
      const source=sources.get(row.owner)
      check(source,'restore_archive_unavailable')
      if (row.gen<source.head.gen) continue
      present(routeKey(row)===routeKey(source.head) && BigInt(row.seq)<=BigInt(source.head.seq))
      const old=source.chain.get(row.seq)
      present(!old || old.digest===row.digest)
      source.chain.set(row.seq,{prev:row.prev,digest:row.digest})
    }
  }
  // Only the generation being retired can use its independently reread
  // recovery archive. Its original inbox rows will be outside the new cut.
  // Still reject any conflicting copy found during this cold scan.
  if (retiring) {
    const {expected,verified}=retiring
    const source=sources.get(expected.owner)
    present(!!source && canonical(source.head)===canonical(expected) &&
      String(verified.length)===expected.seq && verified.every(row=>routeKey(row)===routeKey(expected)))
    accept(verified)
  }
  let bytes=0
  const local=env.ARCHIVE
  if (local) {
    const list=async(path:string)=>{
      const reply=await local.fetch('https://archive.local/'+path)
      budget(reply.status!==413)
      present(reply.ok)
      return reply.json() as Promise<string[]>
    }
    const names=await list('batches')
    checkRoom(growth,true,names.length,bytes)
    for(let i=0;i<names.length;i+=32) {
      const reply=await local.fetch('https://archive.local/read',{method:'POST',body:JSON.stringify(names.slice(i,i+32))})
      budget(reply.status!==413)
      present(reply.ok)
      const raw=await reply.arrayBuffer()
      bytes+=raw.byteLength
      checkRoom(growth,true,names.length,bytes)
      accept(decode(new TextDecoder('utf-8',{fatal:true}).decode(raw),false))
    }
    // The inventory binding also authenticates every content-addressed path.
    present(canonical(names)===canonical(await list('inventory')))
  } else {
    const segments=env.DEFINITION.transport==='sealed' ? sealedMeter() : undefined
    const list=async()=>{
      const page=await env.INDEX.list({prefix:'inbox/',limit:512})
      budget(!page.truncated)
      return page.objects.map(({key,version,etag,size})=>({key,version,etag,size}))
    }
    const files=await list()
    checkRoom(growth,false,files.length,bytes,segments)
    for (const file of files) {
      budget(file.size<=8<<20)
      const object=await env.INDEX.get(file.key,{onlyIf:{etagMatches:file.etag}})
      check(object && object.version===file.version && 'body' in object,'restore_archive_unavailable')
      const roll=await readRoll(object.body,file.key.endsWith('.gz'),byteLimit-bytes,file.size)
      bytes+=roll.bytes
      checkRoom(growth,false,files.length,bytes,segments)
      accept(segments ? await expandSealed(env.INDEX,roll.text,segments) : decode(roll.text,true))
      if (segments) checkRoom(growth,false,files.length,bytes,segments)
    }
    present(canonical(files)===canonical(await list()))
  }
  for (const {head,chain} of sources.values()) {
    let digest=ZERO
    for (let i=1;i<=Number(head.seq);i++) {
      const part=chain.get(String(i))
      check(part && part.prev===digest,'restore_archive_unavailable')
      digest=part.digest
    }
    present(digest===head.digest)
  }
}

export async function checkRestoreArchive(env:Archive,heads:Head[],growth:Growth,retiring?:Retiring) {
  try {
    await inspect(env,heads,growth,retiring)
  } catch (error) {
    // Operators on one namespace receive no file identity or foreign payload.
    if (error instanceof Error && ['archive_budget','restore_archive_budget'].includes(error.message))
      throw Error('restore_archive_budget')
    throw Error('restore_archive_unavailable')
  }
}
