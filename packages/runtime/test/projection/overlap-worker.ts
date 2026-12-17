import {createHash} from 'node:crypto'
import {Projection,type Bucket,type Pin,type ProjectionMeter,type PublishOptions} from '../../src/projection/index.ts'
import {runPartition} from '../../src/projection/parts.ts'
import {dataset,link,next,repo,scope,source} from './fixtures.ts'

function ensure(value:unknown,message:string):asserts value {
  if (!value) throw Error(message)
}
type Blob = {bytes:ArrayBuffer,etag:string,size:number}
const hash=(bytes:ArrayBuffer)=>createHash('sha256').update(new Uint8Array(bytes))
const encoder=new TextEncoder()

// Release all outstanding operations together. There is no other asynchronous
// I/O during publication. Round counts are deterministic, elapsed time includes
// the Worker, timer jitter and real hashing, Parquet and verification work.
class Storage implements Bucket {
  files=new Map<string,Blob>()
  waves:string[][]=[]
  waiting:(()=>void)[]=[]
  delay:number|null=null
  fault=''
  fail(name:string) {
    if (this.fault===name) {
      this.fault=''
      throw Error('interrupted '+name)
    }
  }
  async step(method:string,key:string) {
    if (this.delay===null) return
    const name=method+':'+(key.startsWith('reverse/heads/')?'reverseHead':key.split('/')[0])
    const delay=this.delay
    await new Promise<void>(resolve=>{
      if (!this.waiting.length) {
        this.waves.push([])
        setTimeout(()=>{for (const done of this.waiting.splice(0)) done()},delay)
      }
      this.waves.at(-1)!.push(name)
      this.waiting.push(resolve)
    })
    this.fail(name)
  }
  async get(name:string,options?:Parameters<Bucket['get']>[1]) {
    await this.step('get',name)
    const file=this.files.get(name)
    if (!file) return null
    const {bytes,etag,size}=file
    if (options) ensure('etagMatches' in options.onlyIf && options.onlyIf.etagMatches===etag,'stale range')
    const range=options?.range
    const body=range?bytes.slice(range.offset,range.offset+range.length):bytes.slice(0)
    return {range,size,etag,text:async()=>new TextDecoder().decode(body),arrayBuffer:async()=>body}
  }
  async head(name:string) {
    await this.step('head',name)
    const file=this.files.get(name)
    if (!file) return null
    return {size:file.size,etag:file.etag,checksums:{sha256:new Uint8Array(hash(file.bytes).digest()).buffer}}
  }
  async put(name:string,data:ArrayBuffer|string,{onlyIf,sha256}:Parameters<Bucket['put']>[2]) {
    await this.step('put',name)
    const prior=this.files.get(name)
    if ('etagMatches' in onlyIf ? onlyIf.etagMatches!==prior?.etag : !!prior) return null
    const bytes=typeof data==='string'?encoder.encode(data).buffer:data.slice(0)
    const etag=hash(bytes).digest('hex')
    if (sha256!==undefined) ensure(etag===sha256,'checksum')
    else ensure(name.startsWith('heads/') || name.startsWith('reverse/heads/'),'missing upload checksum')
    const size=bytes.byteLength
    this.files.set(name,{size,etag,bytes})
    return {size,etag}
  }
}

const added=next(source('ordered'),{id:'print',rels:[link(dataset),link(repo)]})
const edit=next(added,{id:'print',event:'edit',data:'{"price":"1"}',rels:[link(dataset,1)]})
const move=next(edit,{id:'print',event:'move',rels:[link(dataset),link(repo,1)]})
const remove=next(move,{id:'print',event:'delete',deleted:1,rels:[link(dataset,1)]})
const reset=next(source('ordered',scope,2),{id:'fresh',rels:[link(repo)]})
const cuts:[string,typeof added,PublishOptions][]=[
  ['insert',added,{}],['deferred',edit,{reverse:false}],['catchup',move,{}],
  ['compact',remove,{compact:true}],['generation',reset,{}],
]

async function exercise(overlap:boolean,ms:number,fault:string) {
  const bucket=new Storage()
  let meter!:ProjectionMeter
  const options={buckets:1,parallelReads:4 as const,overlap,
    projectors:{count:1 as const,run:(job:Parameters<typeof runPartition>[1])=>runPartition(bucket,job,'one')},
    onProjection:(m:ProjectionMeter)=>{meter=m}}
  const projection=new Projection(bucket,options)
  const reader=new Projection(bucket)
  const screens=[]
  let previous:Pin|undefined
  for (const [name,row,opts] of cuts) {
    const publish=()=>projection.publish(scope,[row],[row],opts)
    if (name==='compact' && fault) {
      bucket.fault=fault
      bucket.delay=0
      let failure=''
      try { await publish() } catch(e) {failure=(e as Error).message}
      ensure(failure==='interrupted '+fault,'unexpected fault '+failure)
      ensure(!bucket.waiting.length && !meter.complete,'undrained work')
      bucket.delay=null
      const after=await reader.pin(scope)
      if (fault==='put:reverseHead') {
        ensure(meter.headCommitted && after.heads[0].digest===row.digest,'lost main cut')
        ensure((await reader.query([scope],{kind:'incoming'})).rows.length===0,'unsafe reverse fallback')
      } else ensure(!meter.headCommitted && after.commit===previous?.commit,'published incomplete cut')
    }
    bucket.waves=[]
    bucket.delay=ms
    const started=Date.now()
    const pin=await publish()
    const elapsedMs=Date.now()-started
    bucket.delay=null
    const {waves}=bucket
    const optsAt={atLeast:pin.heads}
    const incoming=await reader.query([scope],{kind:'incoming'},optsAt)
    const outgoing=await reader.query([scope],{kind:'outgoing'},optsAt)
    const point=await reader.query([scope],{kind:'point',id:'print'},optsAt)
    const typed=await reader.query([scope],{kind:'where',where:{price:'1'}},optsAt)
    const tombstones=await reader.query([scope],{kind:'incoming',includeDeleted:true},optsAt)
    screens.push({name,waves,elapsedMs,pin,meter,incoming,outgoing,point,typed,tombstones})
    previous=pin
  }
  const history=[]
  for (const {pin} of screens)
    history.push(await reader.query([scope],{kind:'incoming'},{asOf:[pin.commit]}))
  return {screens,history}
}

export type Result=Awaited<ReturnType<typeof exercise>>
export default {
  async fetch(req:Request) {
    const {overlap,ms,fault}=await req.json<{overlap:boolean,ms:number,fault:string}>()
    try { return Response.json(await exercise(overlap,ms,fault)) }
    catch (e) { return new Response((e as Error).stack,{status:500}) }
  }
}
