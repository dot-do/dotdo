// Read only the W2/W3 retained evidence. Reconstruct original member bytes
// by matching each stored SHA and length to a contiguous source interval.
// This deliberately does not use or modify any live workload directory.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {createReadStream,mkdtempSync,mkdirSync,readdirSync,readFileSync,statSync,writeFileSync} from 'node:fs'
import {rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {setTimeout as pause} from 'node:timers/promises'
import {pathToFileURL} from 'node:url'
import {Request,Response} from 'miniflare'
import {canonical,verifyVersion} from 'digital-objects/durable-contract'
import {archive} from '../src/archive.ts'
import {PackedArchive,pin,seal,type Member} from './packs.ts'
import {verifyCopy} from './packs-verify.ts'

async function reconstruct(label:'w2'|'w3') {
  const records=join(import.meta.dirname,'../../../poc/mutation-parquet/handoff/evidence')
  const {id,independent:proof}=JSON.parse(readFileSync(join(records,'window-'+label+'.json'),'utf8'))
  assert(proof.exact && proof.owners===1 && proof.verified===7200)
  const fixtures=readdirSync(tmpdir()).filter(name=>name.startsWith('dotdo-window-'+id+'-'))
  assert.equal(fixtures.length,1,'need the one retained local evidence directory')
  const file=join(tmpdir(),fixtures[0],'evidence.sqlite')
  assert.equal(statSync(file).size,proof.evidenceBytes)
  const hash=createHash('sha256')
  for await(const part of createReadStream(file,{highWaterMark:1<<20})) hash.update(part)
  assert.equal(hash.digest('hex'),proof.evidenceSha256)
  const db=new DatabaseSync(pathToFileURL(file).href+'?immutable=1&mode=ro',{readOnly:true})
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON')
    const sizes=new Set<number>(),pending=new Map<string,number>()
    for(const {key,hash,bytes} of db.prepare('SELECT key,hash,bytes FROM objects ORDER BY seen,key').iterate()) {
      assert(typeof key==='string' && key===hash+'.ndjson' && typeof bytes==='number' && bytes>0 && bytes<1<<20)
      sizes.add(bytes)
      pending.set(key,bytes)
    }
    assert.equal(pending.size,proof.sink.objects)
    const order=[...pending.keys()]
    const maximum=Math.max(...sizes)
    const rows:Buffer[]=[]
    let previous='0'.repeat(64)
    for(const {raw} of db.prepare('SELECT raw FROM journal ORDER BY seq').iterate()) {
      assert(typeof raw==='string')
      const row=JSON.parse(raw)
      verifyVersion(row)
      assert(row.prev===previous && Number(row.seq)===rows.length+1 && canonical(row)===raw)
      previous=row.digest
      rows.push(Buffer.from(raw+'\n'))
      if(rows.length%256===0) await pause(3)
    }
    assert.equal(rows.length,proof.verified)
    let positions=0,bytes=0
    const members=new Map<string,Buffer>()
    for(let i=0;i<rows.length;i++) {
      const rolling=createHash('sha256')
      let size=0
      for(let j=i;j<Math.min(rows.length,i+100);j++) {
        size+=rows[j].length
        if(size>maximum) break
        rolling.update(rows[j])
        if(!sizes.has(size)) continue
        const key=rolling.copy().digest('hex')+'.ndjson'
        if(!pending.has(key)) continue
        assert.equal(pending.get(key),size)
        pending.delete(key)
        members.set(key,Buffer.concat(rows.slice(i,j+1)))
        positions+=j-i+1
        bytes+=size
      }
      if(i%256===0) await pause(3)
    }
    assert(!pending.size && positions===rows.length+proof.sink.duplicates && bytes===proof.sink.bytes)
    return {members:new Map(order.map(k=>[k,members.get(k)!])),source:proof.evidenceSha256,positions,bytes}
  } finally {db.close()}
}

async function prepare(root:string,target:number,expected:Map<string,Buffer>) {
  const dir=join(root,String(target))
  mkdirSync(dir,{mode:0o700})
  let tail:Member[]=[],packs=0,cpu=0,wall=0
  const write=(row:Member)=>writeFileSync(join(dir,row.key),row.body,{flag:'wx',mode:0o600})
  let i=0
  for(const [key,body] of expected) {
    if(!target) write({key,body})
    else {
      tail.push({key,body})
      if(tail.length===target) {
        const before=process.cpuUsage(),t=performance.now()
        seal(dir,tail)
        wall+=performance.now()-t
        const delta=process.cpuUsage(before)
        cpu+=(delta.user+delta.system)/1000
        tail=[]
        packs++
      }
    }
    if(++i%32===0) await pause(4)
  }
  for(const row of tail) write(row)
  const checked=verifyCopy(dir,expected)
  const base=target===0 ? await archive(dir) : null
  const packed=target ? new PackedArchive(dir,pin([...expected.keys()])) : null
  const inventory=async()=>{
    const req=new Request('https://archive.local/inventory')
    const reply=base ? await base(req) : Response.json(await packed!.inventory())
    assert.equal(reply.status,200)
    return await reply.json() as string[]
  }
  const read=async(key:string)=>{
    const req=new Request('https://archive.local/'+key)
    const found=packed?.read(new URL(req.url).pathname.slice(1))
    const reply=base ? await base(req) : new Response(new Uint8Array(found!.body))
    assert.equal(reply.status,200)
    const body=Buffer.from(await reply.arrayBuffer())
    assert(expected.get(key)!.equals(body))
    return found?.physical??body.length
  }
  return {target,checked,packs,loose:checked.files-packs,sealMs:wall,sealCpuMs:cpu,inventory,read}
}

async function timed<T>(run:()=>Promise<T>) {
  const start=performance.now(),cpu=process.cpuUsage()
  const value=await run()
  const ms=performance.now()-start
  const delta=process.cpuUsage(cpu)
  return {ms,cpu:(delta.user+delta.system)/1000,value}
}

async function run(label:'w2'|'w3') {
  const {members,source,positions,bytes}=await reconstruct(label)
  const keys=[...members.keys()].sort()
  const probes=Array.from({length:24},(_,i)=>keys[Math.floor((i+.5)*keys.length/24)])
  const root=mkdtempSync(join(tmpdir(),'dotdo-pack-screen-'))
  try {
    const arms=[]
    for(const width of [0,32,128]) arms.push(await prepare(root,width,members))
    type Timing={width:number,ms:number,cpu:number,readMs:number,readCpu:number,readBytes:number}
    const pairs:Timing[][]=[]
    for(const sequence of [[0,1,2],[0,1,2],[1,2,0],[2,0,1]]) {
      const sample=[]
      for(const index of sequence) {
        const arm=arms[index]
        await pause(80)
        const listing=await timed(arm.inventory)
        assert(keys.length===listing.value.length && keys.every((name,i)=>name===listing.value[i]))
        const reads=await timed(async()=>{
          let total=0
          for(const key of probes) total+=await arm.read(key)
          return total
        })
        sample.push({width:arm.target,ms:listing.ms,cpu:listing.cpu,readMs:reads.ms,readCpu:reads.cpu,readBytes:reads.value})
      }
      pairs.push(sample)
    }
    const stats=arms.map(arm=>{
      const rows=pairs.slice(1).flat().filter(row=>row.width===arm.target)
      const median=(key:keyof typeof rows[number])=>rows.map(r=>r[key]).sort((a,b)=>a-b)[1]
      return {target:arm.target,ms:median('ms'),cpu:median('cpu'),readMs:median('readMs'),
        readCpu:median('readCpu'),readBytes:median('readBytes')}
    })
    console.log(JSON.stringify({label,node:process.version,source,positions,bytes,keys:keys.length,
      handles:process.env.DOTDO_ARCHIVE_HANDLES,arms,pairs,stats},(_k,v)=>typeof v==='number'?+v.toFixed(3):v))
  } finally {await rm(root,{recursive:true,force:true})}
}

if(import.meta.main) {
  const [mode,label]=process.argv.slice(2)
  assert(mode==='--local' && (label==='w2'||label==='w3') && process.argv.length===4)
  assert.equal(process.env.DOTDO_ARCHIVE_HANDLES,'8192','match the retained-descriptor control')
  await run(label)
}
