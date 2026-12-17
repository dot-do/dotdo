// Live, only the scoped test account. Isolated namespace, no credentials or object IDs saved.
import { session } from '../transport/pipeline-session.mjs'
import { withWorker } from '../transport/pipeline-worker.mjs'
import { digest } from '../shared.mjs'
import { setTimeout as wait } from 'node:timers/promises'
import { build } from 'esbuild'
import { auditFork } from './check.ts'
import { writeFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
type Rows = ReturnType<typeof auditFork>['rows']
type Cut = { id: string, at: number, bookmark: string, snapshot: Rows }
type Invoke = {
  (path: '/verify'): Promise<{ source: Rows, branch: Rows }>
  (path: string): Promise<Cut>
}
type Label = 'bookmarkA' | 'bookmarkB' | 'timestamp'
type Call = {
  label: Label, ageMs: number, status: number, codes?: number[], issue?: string,
  bytes?: number, ms?: number, sameBookmark?: boolean, sameContent?: boolean, walBytes?: number
}
type Report = {
  start: string, settle: boolean, cleanup: Record<string,unknown>, calls: Call[],
  verified: Partial<Record<Label, {rows: number, sha256: string}>>,
  cuts?: {a:number, timestamp:string, b:number},
  branch?: {from: string, separateObject: boolean, sourceUnchanged: boolean, before: string, after: string, source: string},
  ok?: boolean, failure?: string, end?: string
}
const settle=process.argv[3]==='--settled'
assert.deepEqual(process.argv.slice(2),settle?['--semantics','--settled']:['--semantics'])
const dir=import.meta.dirname
const auth=await session()
const report:Report={start:new Date().toISOString(),settle,cleanup:{},calls:[],verified:{}}
const {outputFiles}=await build({absWorkingDir:dir,entryPoints:['fork-worker.mjs'],bundle:true,
  format:'esm',write:false,external:['cloudflare:workers']})
const hash=(rows:Rows)=>digest(JSON.stringify(rows))
async function download(ns:string,item:Cut,label:Label,timestamp?:string){
  assert(/^[a-f0-9]{64}$/.test(item.id)&&report.calls.length<18)
  const params=new URLSearchParams({durable_object_id:item.id,...(timestamp?{timestamp}:{bookmark:item.bookmark})})
  const start=Date.now()
  const path='https://api.cloudflare.com/client/v4/accounts/'+auth.account+'/workers/durable_objects/namespaces/'+ns+'/export?'
  const r=await fetch(path+params,{headers:{authorization:'Bearer '+auth.token},signal:AbortSignal.timeout(30000),redirect:'error'})
  const call:Call={label,ageMs:start-item.at,status:r.status}
  report.calls.push(call)
  if(!r.ok){
    const body=await r.json().catch(()=>({})) as {errors?: {code:number,message?:string}[]}
    call.codes=body.errors?.map(e=>e.code)
    if(r.status===400 && body.errors?.some(e=>String(e.message??e).includes('before this database existed'))){
      call.issue='Requested time is before this database existed.'
      return null
    }
    if([409,429,503].includes(r.status)){
      if(r.status===429)await wait(Math.max(65000,1000*Number(r.headers.get('retry-after')||0)))
      return null
    }
    throw Error('Export HTTP '+r.status)
  }
  const input=Buffer.from(await r.arrayBuffer())
  call.bytes=input.length
  call.ms=Date.now()-start
  const data=auditFork(input)
  call.sameBookmark=data.bookmark===item.bookmark
  call.sameContent=JSON.stringify(data.rows)===JSON.stringify(item.snapshot)
  call.walBytes=data.walBytes
  console.log(call)
  if(!call.sameContent||(!timestamp&&!call.sameBookmark))return null
  report.verified[label]={rows:data.rows.length,sha256:await hash(data.rows)}
  return data.rows
}
try {
  await withWorker({...auth,sqliteProbe:true,settleMs:45000,cleanup:report.cleanup,script:outputFiles[0].text,
    bindings:[{type:'durable_object_namespace',class_name:'Probe',name:'PROBES'}]},async(invoke:Invoke,ns:string)=>{
    const a=await invoke('/a')
    assert.equal(a.snapshot.length,3)
    assert(a.bookmark)
    console.log('Committed A',a.at)
    const results:Partial<Record<'a'|'b'|'time',Rows|null>>={}
    if(settle){
      // Prove the cold cut exists *before* choosing our timestamp.
      await wait(78000)
      results.a=await download(ns,a,'bookmarkA')
      if(!results.a){await wait(65000);results.a=await download(ns,a,'bookmarkA')}
      assert(results.a,'A unavailable before time selection')
      await wait(5000)
    }else await wait(16500)
    const timestamp=new Date(Math.floor(Date.now()/1000)*1000).toISOString()
    await wait(4000)
    const b=await invoke('/b')
    assert(a.id===b.id&&b.bookmark&&b.bookmark!==a.bookmark)
    assert.deepEqual(b.snapshot,[[1,'original-b'],a.snapshot[2],[4,'insert-b']])
    report.cuts={a:a.at,timestamp,b:b.at}
    assert(Date.parse(timestamp)-a.at>=15000&&b.at-Date.parse(timestamp)>=3000)
    console.log('Committed B',report.cuts)
    // Each wave starts at most three exports. Give cold storage time to settle.
    for(const delay of [75000,65000,65000]){
      await wait(delay)
      results.a??=await download(ns,a,'bookmarkA')
      results.b??=await download(ns,b,'bookmarkB')
      if(!results.time&&!report.calls.some(c=>c.label==='timestamp'&&c.status===400)){
        results.time=await download(ns,a,'timestamp',timestamp)
      }
      if(results.a&&results.b&&(results.time||report.calls.some(c=>c.label==='timestamp'&&c.status===400)))break
    }
    const historic=results.a??results.time
    assert(historic,'No verified historical cut')
    const copy=await invoke('/fork/'+Buffer.from(JSON.stringify(historic)).toString('hex'))
    assert(copy.id!==a.id)
    assert.deepEqual(copy.snapshot,a.snapshot)
    const edit=await invoke('/edit')
    assert.deepEqual(edit.snapshot,[a.snapshot[0],[2,'branch-c'],a.snapshot[2]])
    assert(edit.id===copy.id)
    const check=await invoke('/verify')
    assert.deepEqual(check.source,b.snapshot)
    assert.deepEqual(check.branch,edit.snapshot)
    report.branch={from:results.a?'bookmarkA':'timestamp',separateObject:true,sourceUnchanged:true,
      before:await hash(copy.snapshot),after:await hash(check.branch),source:await hash(check.source)}
    assert(results.a&&results.b&&results.time,'At least one historical export unavailable')
  })
  report.ok=true
} catch(e){
  report.ok=false
  report.failure=(e instanceof Error ? e.message : 'Unknown error').split('\n')[0].replace(/[A-Za-z0-9_-]{24,}/g,'…').slice(0,120)
  process.exitCode=1
} finally {
  report.end=new Date().toISOString()
  const file='fork-'+Date.now()+'.json'
  await writeFile(dir+'/'+file,JSON.stringify(report,null,2)+'\n',{flag:'wx'})
  console.log(file,report.ok,report.failure,report.cleanup)
}
