import assert from 'node:assert/strict'
import { test } from 'node:test'
import { registerHooks } from 'node:module'
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { advance,start } from '../test/oracle/fixture.ts'
import { auditHistory } from '../test/oracle/history.ts'
import { prepare, compare, local, loadPilot, validateObjects, main } from './analytics.ts'

function sample() {
  const scope = {tenant:'synthetic',env:'preview',ns:'prints.invalid/catalog',branch:'main',variant:'control'}
  const scopes = [scope,{...scope,ns:'research.invalid/items'}]
  const pins = scopes.map((s,i)=>({scope:s,heads:[start('east',s),start('west',s)],commit:String(i).repeat(64)}))
  const [east,west] = pins[0].heads
  const history = [advance(east,{data:'{ "large": 18446744073709551615 }'}),advance(west)]
  for (let n=0;n<10;n++) history.push(advance(east,{data:'{"p":'+n+'}'}))
  history.push(advance(west,{deleted:1,data:'',event:'delete'}))
  history.push(advance(pins[1].heads[0]))
  const model = auditHistory(pins.flatMap(p=>p.heads),history)
  const proof = {complete:true,unique:history.length,duplicates:1}
  const shadow = {owners:4,documents:model.documents.length,edges:model.edges.length,commits:pins.map(p=>p.commit)}
  return {proof,shadow,pins,history}
}

test('SQL on a pinned vector rejects adjacent controls, preserves decimal order and audits retries and empty owners', async () => {
  const plan=prepare(sample())
  const response=await local(plan)
  const result=compare(plan,response)
  assert.equal(result.unique,14)
  assert.equal(result.emptyOwners,1)
  assert.equal(result.duplicates,1)
  assert.equal(result.tombstones,1)
  assert.equal(result.live,2)
  assert.equal(result.owners,4)
  assert.throws(()=>compare(plan,{...response,scoped:response.scoped.slice(1)}))
  assert.throws(()=>compare(plan,{...response,latest:response.latest.slice(1)}))
  assert.throws(()=>compare(plan,{...response,raw:response.raw.map((r,i)=>i?r:{...r,h:r.row_digest})}))
  assert.throws(()=>compare(plan,{...response,scoped:response.raw}))
})

test('reject forged evidence, missing owner, missing tail, tampered raw data and wrong scope',()=>{
  for (const breakEvidence of [
    (s:ReturnType<typeof sample>)=>{s.proof.complete=false},
    (s:ReturnType<typeof sample>)=>{s.pins[1].heads.pop()},
    (s:ReturnType<typeof sample>)=>{s.history.pop();s.proof.unique--},
    (s:ReturnType<typeof sample>)=>{s.history[0].data='{}'},
    (s:ReturnType<typeof sample>)=>{s.pins[0].scope.tenant='other'},
    (s:ReturnType<typeof sample>)=>{s.shadow.commits.reverse()},
  ]) {
    const details=sample()
    breakEvidence(details)
    assert.throws(()=>prepare(details))
  }
})

test('pilot receipts and cleanup reject ambiguous cuts, unrecognized objects and path traversal',()=>{
  const stage={stage:'independent sink and shadow parity',details:sample()}
  const done={stage:'verified teardown'}
  for(const events of [[],[stage],[stage,stage,done],[done],[stage,{stage:'rejected'}]])
    assert.throws(()=>loadPilot(JSON.stringify({events})))
  for(const key of ['new.parquet','__r2_data_catalog/../../escapes.parquet','__r2_data_catalog/v/foreign.txt',
    '__r2_data_catalog/v/%2F.parquet','__r2_data_catalog/v/evil?param=.parquet'])
    assert.throws(()=>validateObjects([{key,size:1}]))
  validateObjects([{key:'__r2_data_catalog/wh-id/table-id/metadata/v1.metadata.json',size:1}])
})

// The module hook links the dynamic POC helper to this isolated substitute.
// No Wrangler process, real token or network requests are involved.
let expected:Awaited<ReturnType<typeof local>>
let expectedBucket=''
export function access() {
  return {account:'0'.repeat(32),control:'test-control',token:'test-token',async sql(bucket:string,query:string){
    assert.equal(bucket,expectedBucket)
    const rows=query.startsWith('WITH ')?expected.latest:query.includes(' WHERE ')?expected.scoped:expected.raw
    return {status:200,code:null,result:{rows,metrics:{bytes_scanned:120,files_scanned:1}}}
  }}
}

test('binding-only analytics lifecycle tears down owned assets on success and SQL mismatch',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'offline-basin-'))
  const file=join(dir,'fixture.json')
  const input=JSON.stringify({events:[
    {stage:'independent sink and shadow parity',details:sample()},{stage:'verified teardown'}]})
  await writeFile(file,input)
  const plan=loadPilot(input)
  expected=await local(plan)
  const links=registerHooks({resolve(specifier,context,next){
    if(specifier===new URL('../../../poc/mutation-parquet/basin/access.ts',import.meta.url).href)
      return {shortCircuit:true,url:import.meta.url}
    return next(specifier,context)
  }})
  const receipts:string[]=[]
  t.after(async()=>{
    links.deregister()
    await rm(dir,{recursive:true})
    for (const pathname of receipts)await rm(pathname)
  })
  t.mock.method(console,'log',(...args:unknown[])=>{
    if (args[0]==='Analytics receipt')receipts.push(String(args[1]))
  })
  let bucket=false,worker=false,catalog=false,objects=false,sends=0
  const jobs=new Map<string,{name:string,id:string}>()
  const key='__r2_data_catalog/wh-id/table-id/data/9a8597-166.parquet'
  const ok=(result:unknown={})=>Response.json({success:true,result})
  const missing=(code:number)=>Response.json({success:false,errors:[{code}]},{status:404})
  t.mock.method(globalThis,'fetch',async(url:string,opts:RequestInit)=>{
    const {method,body,headers}=opts
    const got=new URL(url)
    if(got.hostname===expectedBucket+'.test.workers.dev') {
      assert(worker)
      if(!new Headers(headers).has('authorization'))return new Response(null,{status:403})
      if(got.pathname==='/ready')return Response.json({ready:true})
      assert.equal(got.pathname,'/send')
      assert.equal(method,'POST')
      objects=true
      sends++
      return Response.json({count:plan.deliveries.length})
    }
    const base='https://api.cloudflare.com/client/v4/accounts/'+'0'.repeat(32)
    assert(url.startsWith(base))
    const path=url.slice(base.length).split('?')[0]
    const data=typeof body==='string'?JSON.parse(body):null
    assert.equal(new Headers(headers).get('authorization'),'Bearer test-control')
    if(path==='/workers/subdomain')return ok({subdomain:'test'})
    if(path.startsWith('/workers/scripts/')) {
      if(path.endsWith('/settings'))return worker?ok({bindings:[{name:'TRIAL_ID',text:expectedBucket}]}):missing(10007)
      assert(path.startsWith('/workers/scripts/'+expectedBucket))
      if(path.endsWith('/subdomain'))return ok()
      if(method==='PUT') {
        assert(body instanceof FormData)
        const m=JSON.parse(String(body.get('metadata')))
        assert(m.bindings.some((b:{name:string,stream?:string})=>b.name==='STREAM' && b.stream===jobs.get('streams')!.id))
        worker=true
        return ok()
      }
      assert.equal(method,'DELETE')
      worker=false
      return ok()
    }
    if(path.startsWith('/pipelines/v1/')) {
      const [kind,id]=path.split('/').slice(3)
      if(method==='POST'){
        if(kind==='streams')assert.equal(data.http.enabled,false)
        if(kind==='sinks')assert.equal(data.config.bucket,expectedBucket)
        const row={...data,id:String(jobs.size+1).padStart(32,'0')}
        jobs.set(kind,row)
        return ok(row)
      }
      if(!id)return ok(jobs.has(kind)?[jobs.get(kind)]:[])
      assert.equal(jobs.get(kind)?.id,id)
      if(method==='DELETE'){jobs.delete(kind);return ok()}
      return ok({status:'running'})
    }
    if(path.startsWith('/basin-catalog/')){
      if(!bucket)return missing(10006)
      assert(path.startsWith('/basin-catalog/'+expectedBucket))
      if(path.endsWith('/enable')){catalog=true;return ok()}
      if(path.endsWith('/namespaces'))return ok({namespaces:[['audit']]})
      if(path.endsWith('/namespaces/audit/tables'))return ok({identifiers:[{namespace:['audit'],name:'versions'}]})
      if(path.endsWith('/delete')){
        assert(!jobs.size && !worker && method==='POST' && got.search==='?force=true')
        catalog=false
        return new Response(null,{status:204})
      }
      return catalog?ok({id:'2'.repeat(32),status:'active',bucket:expectedBucket}):missing(10006)
    }
    if(path==='/r2/buckets'){
      assert(!bucket)
      assert.match(data.name,/^dd-analytics-[a-f0-9]{24}$/)
      expectedBucket=data.name
      bucket=true
      return ok({name:expectedBucket,creation_date:'today'})
    }
    assert(path.startsWith('/r2/buckets/'))
    if(!bucket)return missing(10006)
    assert(path.startsWith('/r2/buckets/'+expectedBucket))
    if(path.endsWith('/domains/managed'))return ok({enabled:false})
    if(path.endsWith('/domains/custom'))return ok({domains:[]})
    if(path.endsWith('/objects'))return ok(objects?[{key,size:48}]:[])
    if(path.endsWith('/objects/'+key)){
      assert(!catalog && method==='DELETE')
      objects=false
      return ok()
    }
    if(method==='DELETE'){
      assert(!objects && !catalog && !jobs.size && !worker)
      bucket=false
      return ok()
    }
    return ok({name:expectedBucket,creation_date:'today'})
  })
  for (const success of [true,false]) {
    if (success) await main(['--semantics',file])
    else {
      expected.latest.pop()
      await assert.rejects(main(['--semantics',file]),/latest state mismatch/)
    }
    const receipt=await readFile(receipts.at(-1)!,'utf8')
    assert.doesNotMatch(receipt,/test-control|test-token/)
    const trial=JSON.parse(receipt)
    assert.equal(!!trial.proof,success)
    assert(!bucket && !catalog && !worker && !jobs.size && !objects && trial.verifiedCleanup)
    assert.equal(trial.samples.length,3)
    assert.equal(trial.objectBytes,48)
    await assert.rejects(main(['--cleanup','--semantics',receipts.at(-1)!]))
  }
  assert.equal(sends,2)
})
