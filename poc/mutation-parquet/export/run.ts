// Creates only an isolated, temporary SQLite namespace on Semantics.dev.
import { build } from 'esbuild'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as wait } from 'node:timers/promises'
import { mkdir, writeFile } from 'node:fs/promises'
import { withWorker } from '../transport/pipeline-worker.mjs'
import { session } from '../transport/pipeline-session.mjs'
type Seed = {
  name:string, at:number, id:string, bookmark:string, count:number, hash:string, issue?:string
}
type Invoke = (path:'/seed') => Promise<{out:Seed[],clientMs:number}>
type Probe = {
  sample:string, pin:boolean, ageMs:number, headersMs?:number, status?:number, limit?:string,
  codes?:number[], throttled?:boolean, transferMs?:number, receivedMs?:number, bytes?:number,
  issue?:string, fullMs?:number, verified?:number, unzipped?:number, wal?:number
}
type Report = {
  start:string, cleanup:Record<string,unknown>, probes:Probe[], trials:Record<string,number>[],
  seed?:Omit<Seed,'bookmark'|'hash'|'id'>[], seedMs?:number, ok?:boolean, reason?:string, finish?:string
}

assert.deepEqual(process.argv.slice(2), ['--semantics'])
const { account, token } = await session()
const { outputFiles } = await build({ absWorkingDir: import.meta.dirname, entryPoints:['worker.mjs'],
  write:false, format:'esm', bundle:true, external:['cloudflare:workers'] })
const out:Report = { start: new Date().toISOString(), cleanup:{}, probes:[], trials:[] }
const dir = import.meta.dirname
await mkdir(dir+'/../.local',{recursive:true})
let calls = 0
async function probe(ns:string,item:Seed,pin=true) {
  assert(++calls <= 24 && /^sample-[0-6]$/.test(item.name))
  const path = 'https://api.cloudflare.com/client/v4/accounts/'+account+'/workers/durable_objects/namespaces/'+ns+'/export?'
  assert(/^[a-f0-9]{64}$/.test(item.id))
  const params = new URLSearchParams({ durable_object_id:item.id })
  if(pin) params.set('bookmark',item.bookmark)
  const start=Date.now()
  const row:Probe={sample:item.name, pin, ageMs:start-item.at}
  out.probes.push(row)
  const response=await fetch(path+params,{redirect:'error',headers:{authorization:'Bearer '+token},
    signal:AbortSignal.timeout(60000)})
  row.headersMs=Date.now()-start
  row.status=response.status
  row.limit=response.headers.get('ratelimit')?.replace(/"[^"]+"/g,'quota')
  if(!response.ok){
    const failure=await response.json().catch(()=>({})) as {errors?:{code:number,message?:string}[]}
    row.codes=failure.errors?.map(e=>e.code)
    console.error(row.status, failure.errors?.map(e=>String(e.message??e).slice(0,160).replace(/[A-Za-z0-9_-]{24,}/g,'…')))
    if(row.status===429)row.throttled=true
    if([409,503].includes(row.status))return false
    throw Error('export '+row.status+' code '+row.codes)
  }
  const bytes=Buffer.from(await response.arrayBuffer())
  row.transferMs=Date.now()-start
  row.receivedMs=Date.now()-item.at
  row.bytes=bytes.length
  const result=promisify(execFile)(process.execPath,[dir+'/check.ts',String(item.count),item.hash,pin?item.bookmark:''],{timeout:30000})
  assert(result.child.stdin)
  result.child.stdin.on('error',()=>{})
  result.child.stdin.end(bytes)
  try {
    Object.assign(row,JSON.parse((await result).stdout))
  } catch(e) {
    row.issue=e && typeof e==='object' && 'stderr' in e && /^Bookmark mismatch$/m.test(String(e.stderr))
      ? 'Bookmark mismatch' : 'Verification failed'
    console.error(row.issue)
    if(pin && row.issue==='Bookmark mismatch') return false
    throw Error(row.issue)
  }
  row.fullMs=Date.now()-start
  if(item.name==='sample-1' && pin) {
    await writeFile(dir+'/../.local/hosted.zip',bytes,{mode:0o600})
    await writeFile(dir+'/../.local/hosted.json',JSON.stringify({count:item.count,hash:item.hash}),{mode:0o600})
  }
  console.error(item.name,row.status,row.bytes,row.verified)
  return true
}
try {
  await withWorker({account,token,sqliteProbe:true,cleanup:out.cleanup,settleMs:45000,
    bindings:[{type:'durable_object_namespace',name:'PROBES',class_name:'Probe'}],
    script:outputFiles[0].text},async(invoke:Invoke,namespace:string)=>{
    const {out:seed,clientMs}=await invoke('/seed')
    if(seed.some(x=>x.issue))console.error(seed.filter(x=>x.issue))
    assert(seed.length===8 && seed.every(x=>x.bookmark && x.hash && x.at))
    out.seed=seed.map(({bookmark,hash,id,...stat})=>stat)
    out.seedMs=clientMs
    // Local analytics join key only. No authentication material.
    await writeFile(dir+'/../.local/probe-index.json',JSON.stringify({namespace,start:out.start}),{mode:0o600})
    let ok=false
    for(const delay of [0,65000,65000]){
      await wait(delay)
      if(await probe(namespace,seed[1])){ok=true;break}
    }
    assert(ok,'No complete export')
    const pinned=out.probes.at(-1)?.pin
    assert(typeof pinned==='boolean')
    assert(await probe(namespace,seed[1],false))
    for(const i of [0,2]) if(!await probe(namespace,seed[i],pinned)) {
      await wait(65000)
      assert(await probe(namespace,seed[i],pinned))
    }
    // Identical database sizes, disjoint objects. sample-7 remains untouched.
    for(const parallel of [1,4,2]) {
      // The first run saw a 10 starts/minute account throttle. Space cohorts.
      await wait(65000)
      const t=Date.now()
      for(let i=3;i<7;i+=parallel) {
        const batch=await Promise.allSettled(seed.slice(i,i+parallel).map(x=>probe(namespace,x,pinned)))
        assert(batch.every(r=>r.status==='fulfilled' && r.value),'Export comparison incomplete')
        if(parallel===1 && i!==6)await wait(Math.max(0,280-(out.probes.at(-1)?.fullMs??0)))
      }
      const elapsedMs=Date.now()-t
      out.trials.push({parallel,elapsedMs,verifiedRows:8000,verifiedPerSec:Math.round(8e6/elapsedMs)})
      await wait(1250)
    }
  })
  out.ok=true
} catch(e){out.ok=false;out.reason=(e instanceof Error ? e.message : 'Unknown error').slice(0,120);process.exitCode=1}
finally{
  out.finish=new Date().toISOString()
  await writeFile(dir+'/probe-'+Date.now()+'.json',JSON.stringify(out,null,2)+'\n',{flag:'wx'})
  console.log({calls,ok:out.ok,reason:out.reason,cleanup:out.cleanup,trials:out.trials})
}
