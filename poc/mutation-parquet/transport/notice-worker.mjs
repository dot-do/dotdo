import { event } from './k2-fixture.mjs'
import { digest } from '../shared.mjs'

// One trial has a pair of 4,000-row batches per producer. Full rows and notices
// use one sink and an identical schema, including a trial-specific isolation tag.
export const width = 4000
export const columns = Object.keys(event(0,1797515000000))
export function raw(start, sentMs) {
  return Array.from({length:width},(_,i)=>event(start+i,sentMs))
}
export const rawBytes = rows => rows.map(r=>JSON.stringify(r)).join('\n')+'\n'
export function reference(key, hash, sentMs, start) {
  return {ns:'archive.invalid',branch:'main',obj:key,gen:1,seq:start,id:hash,
    type:'segment',h:'sha256',deleted:0,sentMs,data:String(width),rels:'',content:''}
}

async function batch(env, mode, tag, start) {
  const sentMs=Date.now()
  const rows=raw(start,sentMs)
  const key=tag+'-'+start+'.jsonl'
  let hash, committedAt
  let events
  if(mode==='ref'){
    const body=rawBytes(rows)
    hash=await digest(body)
    const put=await env.LOG.put(key,body,{onlyIf:{etagDoesNotMatch:'*'}})
    if(!put)throw Error('Unexpected overwrite')
    committedAt=Date.now()
    events=[reference(key,hash,sentMs,start)]
  } else events=rows
  const wire=events.map(r=>({...r,tag}))
  const before=Date.now()
  await env.STREAM.send(wire)
  const endMs=Date.now()
  return {start,sentMs,endMs,hash,putMs:committedAt && committedAt-sentMs,
    sendMs:endMs-before,totalMs:endMs-sentMs,rows:rows.length}
}
export default {async fetch(req,env){
  const path=new URL(req.url).pathname.match(/^\/(raw|ref)\/([01])\/([0-2])$/)
  if(!path)return new Response(null,{status:404})
  const [,mode,wave,lane]=path
  const tag=env.RUN+'-'+mode+'-'+wave
  const t=Date.now()
  const batches=await Promise.all([0,1].map(i=>batch(env,mode,tag,(+lane*2+i)*width)))
  return Response.json({mode,wave,lane,tag,batches,colo:req.cf.colo,elapsedMs:Date.now()-t})
}}
