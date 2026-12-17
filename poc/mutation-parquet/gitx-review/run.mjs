import { gitx, version } from './source.mjs'
import { stage, repack, open, chunks } from './reuse.mjs'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'

function git(cwd,args,input) {
  const date='2020-01-01T00:00:00Z'
  return execFileSync('git',['-c','core.hooksPath=/dev/null','-c','user.name=POC','-c','user.email=fixture@example.invalid',...args],{
    cwd,env:{PATH:process.env.PATH,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_AUTHOR_DATE:date,GIT_COMMITTER_DATE:date},
    input,maxBuffer:32<<20,stdio:['pipe','pipe','pipe']})
}
export function fixture(count,bytes) {
  const dir=mkdtempSync(join(tmpdir(),'gitx-bases-'))
  try {
    git(dir,['init','-q','--object-format=sha1','-b','main'])
    let seed=42
    for(let i=0;i<count;i++){
      const buf=Buffer.alloc(bytes)
      for(let j=0;j<bytes;j++){
        seed^=seed<<13
        seed^=seed>>>17
        seed^=seed<<5
        buf[j]=seed
      }
      writeFileSync(join(dir,'fixture-'+i),buf)
    }
    git(dir,['add','.'])
    git(dir,['commit','-qm','fixed'])
    const ids=git(dir,['rev-list','--objects','--no-object-names','HEAD']).toString().trim().split('\n').sort()
    const data=git(dir,['pack-objects','--window=0','--threads=1','--stdout','--revs','--no-reuse-object'], 'HEAD\n')
    return {data,ids}
  } finally {rmSync(dir,{recursive:true,force:true})}
}

export function verify(output,ids) {
  const dir=mkdtempSync(join(tmpdir(),'gitx-verify-'))
  try {
    git(dir,['init','-q','--bare','--object-format=sha1'])
    git(dir,['index-pack','--strict','--stdin'],output)
    const present=git(dir,['cat-file','--batch-all-objects','--batch-check=%(objectname)']).toString().trim().split('\n').sort()
    assert.deepEqual(present,ids)
  } finally { rmSync(dir,{recursive:true,force:true}) }
}

const read=db=>db.prepare('SELECT sha, kind, raw AS data FROM objects ORDER BY pos DESC')
const paths={
  submodule(db){
    return [gitx.createPackfile(read(db).all().map(o=>({...o,type:gitx.packObjectTypeToString(o.kind)})))]
  },
  sibling(db){
    return [gitx.generatePackfile(read(db).all().map(o=>({...o,type:o.kind})))]
  },
  async siblingStreaming(db,n){
    const writer=gitx.createStreamingPackWriter(n)
    for(const {sha,kind,data} of read(db).iterate()){
      await writer.writeStreamingObject(sha,gitx.packObjectTypeToString(kind),data.length,ReadableStream.from(chunks(data,16384)))
    }
    return writer.finalize()
  },
  reuse(db){ return repack(db) },
  nativeRecompress(db){ return repack(db,{native:true,recompress:true}) },
  nativeReuse(db){ return repack(db,{native:true}) },
}

async function send(fn,db,n,capture) {
  const sink=createHash('sha256')
  const all=[]
  let bytes=0, first
  const start=performance.now()
  for await(const chunk of await fn(db,n)){
    bytes+=chunk.byteLength
    // First payload bytes, excluding the 12-byte pack and up to 4-byte object header.
    if(bytes>16&&first===undefined)first=performance.now()-start
    sink.update(chunk)
    if(capture)all.push(chunk)
  }
  const elapsed=performance.now()-start
  return {elapsed,first,bytes,digest:sink.digest('hex'),output:capture?Buffer.concat(all):null}
}
const median=a=>+a.toSorted((x,y)=>x-y)[Math.floor(a.length/2)].toFixed(3)

export async function compare(count,bytes,rounds=7) {
  const {data,ids}=fixture(count,bytes)
  const db=open()
  try {
    const start=performance.now()
    const n=await stage(db,chunks(data,8191))
    const ingestMs=+(performance.now()-start).toFixed(3)
    assert.equal(n,ids.length)
    assert.deepEqual(db.prepare('SELECT sha FROM objects ORDER BY sha').all().map(o=>o.sha),ids)
    const sizes=db.prepare('SELECT sum(length(raw)) AS raw,sum(length(compressed)) AS compressed,max(length(compressed)) AS maxCompressed FROM objects').get()
    const eligible=Object.entries(paths)
    const stats={}
    for(const [name,fn] of eligible){
      const warm=await send(fn,db,n,true)
      verify(warm.output,ids)
      stats[name]={bytes:warm.bytes,digest:warm.digest,verified:n,runs:[],first:[]}
    }
    for(let i=0;i<rounds;i++){
      for(const [name,fn] of eligible.slice(i%eligible.length).concat(eligible.slice(0,i%eligible.length))){
        const r=await send(fn,db,n,false)
        assert.equal(stats[name].digest,r.digest)
        stats[name].runs.push(+r.elapsed.toFixed(3))
        stats[name].first.push(r.first)
      }
    }
    for(const s of Object.values(stats)){
      s.medianMs=median(s.runs)
      s.firstPayloadMs=median(s.first)
      delete s.first
    }
    return {count,bytes,objects:n,inputBytes:data.length,ingestMs,sizes,stats}
  } finally {db.close()}
}
export async function chunkCheck(){
  const {data,ids}=fixture(2,64)
  verify(data,ids)
  const raw=await gitx.unpackPackfile(data)
  assert.deepEqual(raw.objects.map(o=>o.sha).sort(),ids)
  const observed=[]
  for(const width of [1,17,data.length]){
    const received=[]
    const writer=gitx.createStreamingPackReader({onObject:async item=>received.push(item.sha)}).getWriter()
    for await(const chunk of chunks(data,width))await writer.write(chunk)
    await writer.close()
    const db=open()
    try{
      await stage(db,chunks(data,width))
      const staged=db.prepare('SELECT sha FROM objects ORDER BY sha').all().map(x=>x.sha)
      assert.deepEqual(staged,ids)
      observed.push({width,streamCallbacks:received.length,streamExact:JSON.stringify(received.sort())===JSON.stringify(ids),staged:staged.length})
    }finally{db.close()}
  }
  return {verifiedObjects:ids.length,bytes:data.length,unpacked:raw.objects.length,observed}
}
if(import.meta.main){
  try {
    const cases=[]
    for(const blobs of [4,64])cases.push(await compare(blobs,65536))
    console.log(JSON.stringify({version,node:process.version,git:git(process.cwd(),['--version']).toString().trim(),cases,parser:await chunkCheck()},null,2))
  } catch(e) {console.error(e.message.slice(0,300),e.stack?.split('\n').slice(0,4).map(l=>l.slice(0,120)));process.exitCode=1}
}
