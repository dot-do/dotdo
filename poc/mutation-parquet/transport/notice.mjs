// A fresh stream and transform write solely to Semantics.dev's existing private
// benchmark JSON sink. Never change the sink or delete by prefix or age.
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { randomBytes } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { setTimeout as wait } from 'node:timers/promises'
import { session } from './pipeline-session.mjs'
import { withWorker } from './pipeline-worker.mjs'
import { event } from './k2-fixture.mjs'
import { audit, scoped, decode } from './notice-proof.mjs'
import { width } from './notice-worker.mjs'
assert.deepEqual(process.argv.slice(2),['--semantics'])
const {account,token}=await session()
const base='https://api.cloudflare.com/client/v4/accounts/'+account
const run='m'+randomBytes(12).toString('hex')
const privateBucket='/r2/buckets/'+run
const sinkBucket='/r2/buckets/sb-poc-pipe'
const pipeline='/pipelines/v1/'
const sink='sb_poc_pipe_json'
const cleanup={}
const report={start:new Date().toISOString(),run,width,cleanup,arms:[],files:[]}
const fields=Object.entries({...event(0,Date.now()),tag:run}).map(([name,value])=>({
  name,type:typeof value==='number'?'int64':'string',required:true}))
let stop=false
for(const s of ['SIGINT','SIGTERM'])process.on(s,()=>{stop=true})
async function api(path,method='GET',value,absent,raw=false){
  const r=await fetch(base+path,{method,redirect:'error',signal:AbortSignal.timeout(60000),
    headers:{authorization:'Bearer '+token,...(value?{'content-type':'application/json'}:{})},
    body:value?JSON.stringify(value):undefined})
  if(raw&&r.ok)return Buffer.from(await r.arrayBuffer())
  const j=await r.json().catch(()=>({}))
  const code=j.errors?.[0]?.code
  if(absent&&r.status===404&&code===absent)return null
  if(!r.ok || j.success===false)throw Error(method+' '+path.split('/')[1]+' '+r.status+' code '+code)
  if(j.result_info?.total_count && Array.isArray(j.result))assert(j.result_info.total_count===j.result.length)
  return j.result
}
const inventory=kind=>api(pipeline+kind+'?per_page=100')
const list=async()=>{
  const objects=await api(sinkBucket+'/objects?prefix=json%2F&per_page=1000')
  assert(objects.length<1000 && objects.every(o=>o.key.startsWith('json/')))
  return objects
}
const sinkPath=k=>sinkBucket+'/objects/'+k
const filePath=k=>privateBucket+'/objects/'+k
const read=async k=>{
  assert(k.startsWith(run+'-ref-') && /^[a-z0-9-]+\.jsonl$/.test(k))
  return api(filePath(k),'GET',null,null,true)
}
async function retry(f){
  for(let i=0;;i++)try{return await f()}catch(e){if(i>=4)throw e;await wait(1500*(i+1))}
}
const created=new Map()
async function create(kind,name,config){
  const old=await inventory(kind)
  assert(!stop && old.length<20 && !old.some(o=>o.name===name))
  created.set(kind,{name})
  const obj=await api(pipeline+kind,'POST',{name,...config})
  assert(obj.name===name && /^[a-f0-9]{32}$/.test(obj.id))
  created.get(kind).id=obj.id
  return obj
}
async function remove(kind){
  if(!created.has(kind))return
  const {name,id}=created.get(kind)
  const find=async()=>(await inventory(kind)).find(x=>x.name===name||x.id===id)
  await retry(async()=>{
    const item=await find()
    if(item){
      assert(item.name===name&&(!id||id===item.id)&&/^[0-9a-f]{32}$/.test(item.id))
      await api(pipeline+kind+'/'+item.id,'DELETE')
    }
    assert(!await find())
  })
  cleanup[kind+'Absent']=true
}
async function preflight(){
  const target=(await inventory('sinks')).find(t=>t.name===sink)
  assert(target?.type==='r2' && target.config.path==='json' && target.config.bucket==='sb-poc-pipe'
    && target.config.rolling_policy.interval_seconds===10 && target.format.type==='json' && target.format.compression==='gzip')
  assert((await api(sinkBucket+'/domains/managed')).enabled===false)
  assert((await api(sinkBucket+'/domains/custom')).domains.length===0)
  const notify=await api('/event_notifications/r2/sb-poc-pipe/configuration','GET',null,11015)
  assert(!notify||notify.queues.length===0)
  assert(await api(privateBucket,'GET',null,10006)===null)
  const objects=await list()
  assert(objects.every(o=>Date.parse(o.last_modified)<Date.now()-86400000))
  return new Set(objects.map(o=>o.key))
}
const initial=await preflight()
let bucket=false,active=false
const owned=new Map()
const scan=async checker=>{
  for(const o of await list()) {
    if(initial.has(o.key)||owned.has(o.key)||!/^json\/[0-9a-f-]+\.json\.gz$/.test(o.key)||o.size>50e6)continue
    const rows=decode(await api(sinkPath(o.key),'GET',null,null,true))
    if(!scoped(rows,run))continue
    owned.set(o.key,o.etag)
    report.files.push({compressed:o.size,records:rows.length,uploaded:o.last_modified})
    if(checker)await checker.accept(rows,Date.parse(o.last_modified),read)
  }
}
try {
  const {outputFiles}=await build({absWorkingDir:import.meta.dirname,entryPoints:['notice-worker.mjs'],
    bundle:true,format:'esm',write:false})
  await api('/r2/buckets','POST',{name:run,storage_class:'Standard'})
  bucket=true
  const stream=await create('streams',run,{http:{enabled:false,authentication:true},schema:{fields}})
  assert(stream.http?.enabled===false)
  const transform=await create('pipelines',run+'_pipe',{sql:'INSERT INTO '+sink+' SELECT * FROM '+run})
  active=true
  const config={account,token,cleanup,settleMs:45000,script:outputFiles[0].text,bindings:[
    {name:'STREAM',type:'pipelines',stream:stream.id},
    {name:'LOG',type:'r2_bucket',bucket_name:run},
    {name:'RUN',type:'plain_text',text:run}
  ]}
  await withWorker(config,async invoke=>{
    const state=await api(pipeline+'pipelines/'+transform.id)
    assert(state.status==='running')
    for(const [mode,wave] of [['raw',0],['ref',0],['ref',1],['raw',1]]) {
      assert(!stop)
      const start=Date.now()
      const calls=await Promise.allSettled([0,1,2].map(i=>invoke('/'+mode+'/'+wave+'/'+i)))
      const elapsedMs=Date.now()-start
      const jobs=calls.filter(r=>r.status==='fulfilled').map(r=>r.value)
      if(jobs.length!==3)throw calls.find(r=>r.status==='rejected').reason
      assert(jobs.every(j=>j.batches.length===2 && j.mode===mode && j.wave===String(wave)))
      const count=6*width
      report.arms.push({mode,wave,count,elapsedMs,rate:Math.round(count*1000/elapsedMs),jobs})
      console.error(mode,wave,elapsedMs)
    }
  })
  const checker=audit(report.arms,run)
  for(let i=0;i<32&&!stop;i++){
    await scan(checker)
    if(checker.result().complete)break
    await wait(4000)
  }
  await wait(11000)
  await scan(checker)
  report.result=checker.result()
  assert.deepEqual(report.result,{complete:true,verified:24*width,notices:12,rows:12*width})
  report.ok=true
} catch(err){
  report.failure=err.message.replace(/[a-z0-9_-]{32,}/gi,'…').slice(0,140)
  process.exitCode=1
} finally{
  const errors=[]
  const attempt=async job=>{try{await job()}catch(e){errors.push(e.message.slice(0,120));process.exitCode=1}}
  for(const kind of ['pipelines','streams'])await attempt(()=>remove(kind))
  if(active)await attempt(async()=>{
    if(!report.ok)await wait(30000)
    await scan(null)
    await retry(async()=>{
      for(const o of await list())if(owned.has(o.key)){
        assert(owned.get(o.key)===o.etag && !initial.has(o.key))
        await api(sinkPath(o.key),'DELETE')
      }
      const current=new Set((await list()).map(o=>o.key))
      assert([...owned.keys()].every(k=>!current.has(k))&&[...initial].every(k=>current.has(k)))
      cleanup.outputsAbsent=owned.size
      cleanup.priorFilesPresent=initial.size
    })
  })
  if(bucket)await attempt(()=>retry(async()=>{
    if(await api(privateBucket,'GET',null,10006)!==null){
      const objects=await api(privateBucket+'/objects?per_page=100')
      assert(objects.length<=12 && objects.every(o=>o.key.startsWith(run+'-ref-') && /^[a-z0-9-]+\.jsonl$/.test(o.key)))
      for(const o of objects)await api(filePath(o.key),'DELETE')
      await api(privateBucket,'DELETE')
    }
    assert(await api(privateBucket,'GET',null,10006)===null)
    cleanup.bucketAbsent=true
  }))
  if(errors.length) { report.ok=false;cleanup.errors=errors }
  report.finish=new Date().toISOString()
  console.log({run,ok:report.ok,failure:report.failure,cleanup,result:report.result})
  await writeFile(import.meta.dirname+'/notice-'+Date.now()+'.json',JSON.stringify(report,null,2)+'\n',{flag:'wx'})
}
