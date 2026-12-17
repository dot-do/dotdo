// Replay a verified synthetic preview cut to a separate, optional Iceberg table.
// Only --semantics deploys. This controller never reuses the research fixture.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { build } from 'esbuild'
import { sealVersion,sha256,ZERO,type Version,type Head } from 'digital-objects/durable-contract'
import { auditHistory,scopeKey,wireText } from '../test/oracle/history.ts'
import type { Pin } from '../src/projection/model.ts'

interface Evidence {
  pins:Pin[]
  history:Version[]
  shadow:{owners:number,documents:number,edges:number,commits:string[]}
  proof:{complete:boolean,unique:number,duplicates:number}
}
type Output = Record<string,unknown>
const names = ['tenant','env','ns','branch','variant','owner_id','gen','obj','seq','seq_key','type','id',
  'deleted','data','h','row_digest','wire'] as const
export const columns = names.map(name=>({name,type:name==='gen'||name==='deleted'?'int64':'string',required:true}))
function project(v:Version) {
  const {tenant,env,ns,branch,variant,owner,gen,obj,seq,type,id,deleted,data,h,digest}=v
  return {tenant,env,ns,branch,variant,owner_id:owner,gen,obj,seq,seq_key:seq.padStart(20,'0'),type,id,
    deleted,data,h,row_digest:digest,wire:wireText(v)}
}
function versionControl(first:Version, patch:Partial<Head>) {
  const {h:_,digest:__,schema:___,...fields}=first
  return sealVersion({...fields,data:'{}',content:'',rels:[],deleted:0,event:'control',seq:'1',prev:ZERO,...patch})
}

// Rebuild the oracle only from authenticated target pins and independently
// recorded owner rows. Never read customer data or infer any missing owner
// from a successful query. Only the pilot's two explicit grants are exported.
export function prepare({pins,history,shadow,proof}:Evidence) {
  assert(proof.complete && proof.duplicates>0 && proof.unique===history.length && history.length<=100,'incomplete pilot')
  assert.equal(pins.length,2)
  assert.deepEqual(pins.map(p=>p.commit),shadow.commits)
  for (const [i,pin] of pins.entries()) {
    assert.match(pin.commit,/^[a-f0-9]{64}$/)
    assert.deepEqual(pin.scope,{tenant:'synthetic',env:'preview',ns:i?'research.invalid/items':'prints.invalid/catalog',
      branch:'main',variant:'control'})
    assert.deepEqual(pin.heads.map(h=>h.owner).sort(),['east','west'])
    assert(pin.heads.every(h=>scopeKey(h)===scopeKey(pin.scope)))
  }
  const heads=pins.flatMap(p=>p.heads)
  const scopes=new Set(pins.map(p=>scopeKey(p.scope)))
  const rows=history.filter(v=>scopes.has(scopeKey(v)))
  const model=auditHistory(heads,rows)
  assert(shadow.owners===heads.length && shadow.documents===model.documents.length && shadow.edges===model.edges.length,
    'shadow totals differ')
  assert(heads.some(h=>h.seq==='0') && model.documents.some(d=>d.deleted===1),'exercise idle owners and tombstones')
  const first=rows[0]
  const terminal=heads.find(h=>h.owner===first.owner && scopeKey(h)===scopeKey(first))!
  const controls = [
    {tenant:'ungranted'}, {env:'isolated'}, {ns:'other.invalid'}, {branch:'experiment'},
    {variant:'B'}, {owner:'outsider'}, {gen:first.gen+1},
    {seq:String(BigInt(terminal.seq)+1n),prev:terminal.digest},
  ].map(patch=>versionControl(first,patch))
  const selected=[...rows,first].map(project) // one explicit retry
  const deliveries=[...selected,...controls.map(project)]
  assert(deliveries.length<=128 && Buffer.byteLength(JSON.stringify(deliveries))<=512*1024,'batch budget')
  const latest=model.documents.map(doc=>project(rows.find(r=>r.digest===doc.digest)!))
  return {model,selected,deliveries,latest,pins}
}
type Plan = ReturnType<typeof prepare>

// Decimal sequence text is lossless through UInt64. Its fixed-width sibling
// orders lexicographically and avoids signed BIGINT casts.
export function statements(plan:Plan) {
  const fields=names.map(name=>'"'+name+'"').join(',')
  const where=plan.model.heads.map(head=>{
    const {tenant,env,ns,branch,variant,owner,gen,seq}=head
    const predicates=Object.entries({tenant,env,ns,branch,variant,owner_id:owner}).map(([name,value])=>{
      assert(/^[a-z0-9./_-]+$/i.test(value),'unsafe pilot selector')
      return '"'+name+'" = '+'\''+value+'\''
    })
    predicates.push('"gen" = '+gen,'"seq_key" <= '+'\''+seq.padStart(20,'0')+'\'')
    return '('+predicates.join(' AND ')+')'
  }).join(' OR ')
  const from=' FROM audit.versions'
  const scoped=from+' WHERE '+where
  const group=['tenant','env','ns','branch','variant','owner_id','gen','type','id'].map(k=>'"'+k+'"').join(',')
  return {
    raw:'SELECT '+fields+from+' LIMIT 129',
    scoped:'SELECT '+fields+scoped+' LIMIT 129',
    latest:'WITH ranked AS (SELECT '+fields+', ROW_NUMBER() OVER (PARTITION BY '+group+
      ' ORDER BY "seq_key" DESC) AS rev'+scoped+') SELECT '+fields+' FROM ranked WHERE rev=1 LIMIT 129',
  }
}

function signature(rows:Output[]) {
  return sha256(JSON.stringify(rows.map(r=>JSON.stringify(columns.map(({name,type})=>{
    assert(Object.hasOwn(r,name) && (typeof r[name]==='string'||(type==='int64' && Number.isSafeInteger(r[name]))),
      'missing or malformed SQL value')
    return String(r[name])
  }))).sort()))
}
export function compare(plan:Plan, actual:{raw:Output[],scoped:Output[],latest:Output[]}) {
  const hashes = {raw:signature(actual.raw),scoped:signature(actual.scoped),latest:signature(actual.latest)}
  assert.equal(hashes.raw,signature(plan.deliveries),'raw delivery mismatch')
  assert.equal(hashes.scoped,signature(plan.selected),'scoped delivery mismatch')
  assert.equal(hashes.latest,signature(plan.latest),'latest state mismatch')
  const oracle=plan.model.openSinkAudit()
  for (const row of actual.scoped) oracle.accept(JSON.parse(String(row.wire)))
  const {complete,unique,duplicates}=oracle.finish()
  assert(complete && duplicates===1,'incomplete source coverage')
  const tombstones=actual.latest.filter(r=>Number(r.deleted)===1).length
  return {hashes,unique,duplicates,owners:plan.model.heads.length,emptyOwners:plan.model.heads.filter(h=>h.seq==='0').length,
    heads:plan.model.heads,tombstones,live:actual.latest.length-tombstones,commits:plan.pins.map(p=>p.commit)}
}

type Job = 'streams'|'sinks'|'pipelines'
type Asset = 'worker'|'bucket'|'catalog'|Job
type ResponseData<T> = {errors?:{code:number}[],success:boolean,result:T,result_info?:{total_count?:number}}
type Entry = {name:string,id:string,http?:{enabled:boolean},config?:{bucket:string,namespace:string,table_name:string},status?:string}
type QueryResult = {status:number,code:number|null,result?:{rows:Output[],metrics?:{bytes_scanned:number,files_scanned:number}}}
type Access = {account:string,control:string,token:string,sql(bucket:string,sql:string):Promise<QueryResult>}
type Registration = {name:string,id?:string,creationDate?:string}
type Bucket = {name:string,creation_date:string}
type Catalog = {bucket:string,id:string,status:string}
type Trial = {
  seed:string,account:'Semantics.dev',started:string,sourceHash:string,events:string[],
  requests:number,senderRequests:number,deliveryBytes:number,deliveryCount:number,expires:number,
  resources:Partial<Record<Asset,Registration>>,cleanup:Partial<Record<Asset,boolean>>,
  samples:{name:string,status:number,code:number|null,elapsedMs:number,afterSendMs:number,
    rows?:number,bytesScanned?:number,filesScanned?:number}[],
  sentAt?:number,proof?:ReturnType<typeof compare>,failures:string[],verifiedCleanup?:string,
  objectCount?:number,objectBytes?:number,estimatedSqlAndPipelineUSD?:number
}
const iso=()=>new Date().toISOString()
const journal=(seed:string)=>join(tmpdir(),'dotdo-analytics-'+seed+'.json')
const idPattern=/^[a-f0-9]{32}$/
const kinds=['streams','sinks','pipelines'] as const
const apiBase='https://api.cloudflare.com/client/v4/accounts/'
const catalogBase='/basin-catalog/'
const flowBase='/pipelines/v1/'
const maxQueries=24

async function retry<T>(run:()=>Promise<T>,tries=5) {
  for(let i=1;;i++){
    try {return await run()}
    catch(e) {if(i>=tries)throw e;await delay(Math.min(i*1000,4000))}
  }
}
async function access():Promise<Access> {
  const path=new URL('../../../poc/mutation-parquet/basin/access.ts',import.meta.url)
  // access() invokes session(), enforcing the exact Semantics.dev account
  // label and SHA-256 fingerprint before returning any credential.
  const auth=await (await import(path.href)).access()
  assert(idPattern.test(auth.account) &&
    auth.control && auth.token && auth.control!==auth.token,'Semantics.dev Basin credential required')
  return auth
}

async function execute(state:Trial,plan?:Plan) {
  assert(state.account==='Semantics.dev' && /^[a-f0-9]{24}$/.test(state.seed) && !state.verifiedCleanup)
  const auth=await access()
  const bucket='dd-analytics-'+state.seed
  const bucketPath='/r2/buckets/'+bucket
  const catalogPath=catalogBase+bucket
  const worker='/workers/scripts/'+bucket
  const workerSettings=()=>api<{bindings:{name:string,text?:string}[]}|null>(worker+'/settings','GET',undefined,10007)
  const names:Record<Asset,string>={worker:bucket,bucket,catalog:bucket,streams:'dd_'+state.seed+'_versions',
    sinks:'dd_'+state.seed+'_ice',pipelines:'dd_'+state.seed+'_transform'}
  const {resources,cleanup}=state
  for (const [asset,entry] of Object.entries(resources)) {
    assert(Object.hasOwn(names,asset) && entry.name===names[asset as Asset] && (!entry.id || /^[a-f0-9-]{32,36}$/i.test(entry.id)),'invalid receipt')
  }
  let canceled=false,cleaning=false,calls=0
  const cancel=()=>{canceled=true}
  const guard=()=>assert(cleaning||(!canceled && Date.now()<state.expires),'expired or interrupted')
  const save=async(event:string,initial=false)=>{
    state.events.push(iso()+' '+event)
    const path=journal(state.seed), file=initial?path:path+'.'+randomBytes(8).toString('hex')
    await writeFile(file,JSON.stringify(state,null,2)+'\n',{mode:0o600,flag:'wx',flush:true})
    if(!initial)await rename(file,path)
  }
  async function api<T>(path:string,method='GET',body?:unknown,absent?:number|'catalog'):Promise<T> {
    guard()
    assert(++calls<=(cleaning?400:100),'control request cap')
    state.requests++
    const form=body instanceof FormData
    const reply=await fetch(apiBase+auth.account+path,{method,redirect:'error',signal:AbortSignal.timeout(15000),
      headers:{authorization:'Bearer '+auth.control,...(form?{}:{'content-type':'application/json'})},
      body:form?body:body===undefined?undefined:JSON.stringify(body)})
    if(reply.status===204 && (method==='DELETE'||(method==='POST' && path===catalogPath+'/delete?force=true')))return null as T
    const result=await reply.json().catch(()=>null) as ResponseData<T>|null
    const code=Number(result?.errors?.[0]?.code)||0
    if(reply.status===404 && absent && (absent===code || (absent==='catalog' && path===catalogPath)))return null as T
    if(!reply.ok || !result?.success)throw Error(method+' '+path.split('/')[1]+' HTTP '+reply.status+' code '+code)
    if(Array.isArray(result.result) && result.result_info?.total_count!=null)
      assert.equal(result.result.length,result.result_info.total_count,'incomplete inventory')
    return result.result
  }
  const list=(kind:Job)=>api<Entry[]>(flowBase+kind+'?per_page=100')
  const getBucket=()=>api<Bucket|null>(bucketPath,'GET',undefined,10006)
  const getCatalog=()=>api<Catalog|null>(catalogPath,'GET',undefined,'catalog')
  const objects=()=>api<{key:string,size:number}[]>(bucketPath+'/objects?per_page=1000')
  const intent=async(kind:Asset)=>{
    resources[kind]={name:names[kind]}
    await save('creating '+kind)
  }
  const create=async(kind:Job,body:object)=>{
    await intent(kind)
    const entry=await api<Entry>(flowBase+kind,'POST',{name:names[kind],...body})
    assert(entry.name===names[kind] && idPattern.test(entry.id),'unexpected '+kind+' identity')
    resources[kind]!.id=entry.id
    await save('created '+kind)
    return entry
  }
  async function deploy(subdomain:string,stream:string,deliveries:Plan['deliveries']) {
    const token=randomBytes(32).toString('hex')
    // The sender can emit only the checked batch, via the binding-only stream.
    const bundle=await build({bundle:true,format:'esm',write:false,define:{BATCH:JSON.stringify(deliveries)},
      stdin:{loader:'ts',contents:`
      declare const BATCH:Record<string,string|number>[]
      export default {
        async fetch(req:Request,env:{EXPIRES:number,HASH:string,STREAM:{send(batch:typeof BATCH):Promise<void>}}) {
          const bytes = new TextEncoder().encode(req.headers.get('authorization') || '')
          const hash = new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))
          const hex = Array.from(hash,x=>x.toString(16).padStart(2,'0')).join('')
          if(req.method!=='POST'||Date.now()>=env.EXPIRES||hex!==env.HASH)return new Response(null,{status:403})
          if(new URL(req.url).pathname==='/ready')return Response.json({ready:true})
          if(new URL(req.url).pathname!=='/send')return new Response(null,{status:404})
          await env.STREAM.send(BATCH)
          return Response.json({count:BATCH.length})
        }
      }`}})
    const form=new FormData()
    form.set('metadata',JSON.stringify({main_module:'index.mjs',compatibility_date:'2026-07-14',
      observability:{enabled:false},limits:{cpu_ms:5000},bindings:[
        {name:'TRIAL_ID',type:'plain_text',text:bucket},
        {name:'HASH',type:'plain_text',text:sha256('Bearer '+token)},
        {name:'EXPIRES',type:'json',json:state.expires},
        {name:'STREAM',type:'pipelines',stream},
      ]}))
    form.set('index.mjs',new Blob([bundle.outputFiles[0].text],{type:'application/javascript+module'}),'index.mjs')
    assert(!await workerSettings(),'sender name conflict')
    await intent('worker')
    await api(worker,'PUT',form)
    await save('created worker')
    await api(worker+'/subdomain','POST',{enabled:true,previews_enabled:false})
    const post=async(route:string,authorized=true)=>{
      guard()
      assert(++state.senderRequests<=14,'sender request cap')
      return fetch('https://'+bucket+'.'+subdomain+'.workers.dev/'+route,{method:'POST',redirect:'error',
        signal:AbortSignal.timeout(15000),headers:authorized?{authorization:'Bearer '+token}:{}})
    }
    await retry(async()=>{
      const r=await post('ready')
      assert(r.ok && (await r.json() as {ready:boolean}).ready,'sender not ready')
    },10)
    assert.equal((await post('ready',false)).status,403)
    state.sentAt=Date.now()
    const response=await post('send')
    assert(response.ok && (await response.json() as {count:number}).count===deliveries.length,'send failed')
    await save('binding acknowledged delivery attempt')
  }
  async function verify(task:Plan) {
    const queries=statements(task)
    const query=async(name:keyof typeof queries)=>{
      guard()
      assert(state.samples.length<maxQueries,'query cap')
      const t=Date.now()
      const {status,code,result}=await auth.sql(bucket,queries[name])
      state.samples.push({name,status,code,elapsedMs:Date.now()-t,afterSendMs:Date.now()-state.sentAt!,
        rows:result?.rows?.length,bytesScanned:result?.metrics?.bytes_scanned,filesScanned:result?.metrics?.files_scanned})
      // Marginal list-price estimate only. Excludes Worker, catalog, R2 and allowances.
      // https://developers.cloudflare.com/basin-sql/platform/pricing/
      // https://developers.cloudflare.com/basin-pipelines/platform/pricing/
      state.estimatedSqlAndPipelineUSD=(0.10*state.deliveryBytes+
        0.0025*state.samples.reduce((n,s)=>n+Math.max(10000000,s.bytesScanned||0),0))/1e9
      await save('SQL '+name+' HTTP '+status)
      assert(status!==401 && status!==403,'SQL authorization failed')
      return result?.rows
    }
    let raw:Output[]|undefined
    for(let n=0;n<maxQueries-2;n++) {
      raw=await query('raw')
      if(raw && raw.length>=task.deliveries.length)break
      await delay(8000)
    }
    assert(raw && raw.length===task.deliveries.length,'incomplete or extra Iceberg deliveries')
    const scoped=await query('scoped')
    const latest=await query('latest')
    assert(scoped && latest,'scoped Basin SQL query failed')
    state.proof=compare(task,{raw,scoped,latest})
    await save('complete pinned SQL parity')
  }

  async function provision(task:Plan) {
    const {subdomain}=await api<{subdomain:string}>('/workers/subdomain')
    assert(/^[a-z0-9-]+$/.test(subdomain) && !await getBucket() && !await getCatalog() && !await workerSettings(),
      'name collision')
    for(const kind of kinds) {
      const entries=await list(kind)
      assert(entries.length<20 && entries.every(r=>r.name!==names[kind]),'no isolated capacity')
    }
    await intent('bucket')
    const b=await api<Bucket>('/r2/buckets','POST',{name:bucket,storage_class:'Standard'})
    assert(b.name===bucket && b.creation_date)
    resources.bucket!.creationDate=b.creation_date
    await save('created bucket')
    assert(!(await api<{enabled:boolean}>(bucketPath+'/domains/managed')).enabled &&
      !(await api<{domains:unknown[]}>(bucketPath+'/domains/custom')).domains.length && !(await objects()).length,
      'expected an empty private bucket')
    await intent('catalog')
    await api(catalogPath+'/enable','POST')
    const catalog=await getCatalog()
    assert(catalog && catalog.bucket===bucket && catalog.status==='active' && /^[a-f0-9-]{32,36}$/i.test(catalog.id))
    resources.catalog!.id=catalog.id
    await save('created catalog')
    const stream=await create('streams',{http:{enabled:false,authentication:true},schema:{fields:columns}})
    assert(stream.http?.enabled===false)
    const sink=await create('sinks',{type:'r2_data_catalog',format:{type:'parquet',compression:'zstd'},
      config:{bucket,namespace:'audit',table_name:'versions',token:auth.token,
        rolling_policy:{file_size_bytes:104857600,interval_seconds:60}}})
    assert(sink.config?.bucket===bucket && sink.config.namespace==='audit' && sink.config.table_name==='versions')
    const pipe=await create('pipelines',{sql:'INSERT INTO '+sink.name+' SELECT * FROM '+stream.name})
    await retry(async()=>assert((await api<Entry>(flowBase+'pipelines/'+pipe.id)).status==='running'),10)
    await deploy(subdomain,stream.id,task.deliveries)
    await verify(task)
  }

  async function teardown() {
    cleaning=true
    const errors:string[]=[]
    const remove=async(kind:Asset,run:()=>Promise<void>)=>{
      if (!resources[kind]) return
      cleanup[kind]=false
      try {
        await retry(run,4)
        cleanup[kind]=true
      } catch (e) {
        const err=e instanceof Error && /^(GET|POST|DELETE|PUT) [a-z0-9-]+ HTTP \d+ code \d+$/.test(e.message)
          ? ' '+e.message : ''
        errors.push(kind+err)
      }
      await save((cleanup[kind]?'absent ':'check failed ')+kind)
    }
    await remove('worker',async()=>{
      const current=await workerSettings()
      if (!current) return
      assert(current.bindings.some(b=>b.name==='TRIAL_ID' && b.text===bucket),'worker ownership changed')
      await api(worker,'DELETE')
      assert(!await workerSettings())
    })
    for (const kind of ['pipelines','streams','sinks'] as const) await remove(kind,async()=>{
      const entry=resources[kind]!
      const match=(r:Entry)=>r.id===entry.id || r.name===entry.name
      const candidates=(await list(kind)).filter(match)
      if (!candidates.length) return
      const [row]=candidates
      assert(candidates.length===1 && row.name===entry.name && idPattern.test(row.id) &&
        (!entry.id || row.id===entry.id),'pipeline asset ownership changed')
      await api(flowBase+kind+'/'+row.id,'DELETE')
      assert(!(await list(kind)).some(match),'pipeline asset remains')
    })
    const ownedBucket=async()=>{
      const b=await getBucket()
      const stamp=resources.bucket?.creationDate
      assert(!b || (resources.bucket && b.name===bucket && (!stamp || b.creation_date===stamp)),'bucket changed')
      return b
    }
    const inventory=async()=>{
      const files=await objects()
      validateObjects(files)
      state.objectCount??=files.length
      state.objectBytes??=files.reduce((n,file)=>n+Number(file.size),0)
      return files
    }
    await remove('catalog',async()=>{
      assert(!errors.length,'writers remain')
      const current=await getCatalog()
      if (!current) return
      assert(await ownedBucket() && current.bucket===bucket &&
        (!resources.catalog?.id || current.id===resources.catalog.id),'catalog changed')
      const ns=await api<{namespaces:string[][],next_page_token?:string}>(catalogPath+'/namespaces')
      assert(!ns.next_page_token && ns.namespaces.length<=1)
      for (const space of ns.namespaces) {
        assert.deepEqual(space,['audit'])
        const tables=await api<{identifiers:{namespace:string[],name:string}[],next_page_token?:string}>(
          catalogPath+'/namespaces/audit/tables')
        assert(!tables.next_page_token && tables.identifiers.length<=1)
        for (const table of tables.identifiers) assert.deepEqual(table,{namespace:['audit'],name:'versions'})
      }
      await inventory()
      // The catalog metadata call retains all objects in this trial's R2 bucket.
      // https://developers.cloudflare.com/api/basin-catalog/methods/delete/
      await api(catalogPath+'/delete?force=true','POST')
      assert(!await getCatalog(),'catalog remains')
    })
    await remove('bucket',async()=>{
      assert(!errors.length,'writers or catalog remain')
      if (!await ownedBucket())return
      assert(!await getCatalog(),'catalog remains')
      const files=await inventory()
      for (const file of files) await api(bucketPath+'/objects/'+file.key,'DELETE')
      assert(!(await objects()).length && await ownedBucket(),'unexpected bucket contents')
      await api(bucketPath,'DELETE')
      assert(!await getBucket(),'bucket remains')
    })
    state.failures=errors
    if (!errors.length) state.verifiedCleanup=iso()
    await save(errors.length?'cleanup incomplete':'verified teardown')
    assert(!errors.length,'cleanup incomplete, check receipt for '+errors.join(', '))
  }

  await save(plan?'allocated':'resuming teardown',!!plan)
  console.log('Analytics receipt',journal(state.seed))
  process.on('SIGINT',cancel)
  process.on('SIGTERM',cancel)
  try {
    if(plan) await provision(plan)
  } finally {
    try {await teardown()}
    finally {process.off('SIGINT',cancel);process.off('SIGTERM',cancel)}
  }
  console.log({requests:state.requests,senderRequests:state.senderRequests,queries:state.samples.length,
    estimatedSqlAndPipelineUSD:state.estimatedSqlAndPipelineUSD,proof:state.proof,verifiedCleanup:state.verifiedCleanup})
}

export function validateObjects(files:{key:string,size:number}[]) {
  assert(Array.isArray(files) && files.length<=200 && files.every(({key,size})=>
    /^__r2_data_catalog\/(?:[a-z0-9_=-]+\/)+(?:[a-z0-9._=-]+\.(?:avro|parquet|metadata\.json)|version-hint\.text)$/i.test(key) &&
    Number.isSafeInteger(Number(size)) && Number(size)>=0),'unrecognized catalog object')
}

export function loadPilot(input:string) {
  assert(Buffer.byteLength(input)<=2*1024*1024,'oversized evidence')
  const {events}=JSON.parse(input) as {events:{stage:string,details:unknown}[]}
  const parity=events.filter(e=>e.stage==='independent sink and shadow parity')
  assert(parity.length===1 && events.at(-1)?.stage==='verified teardown','completed pilot required')
  return prepare(parity[0].details as Evidence)
}

export async function local(plan:Plan) {
  const {DatabaseSync}=await import('node:sqlite')
  const db=new DatabaseSync(':memory:')
  try {
    db.exec("ATTACH DATABASE ':memory:' AS audit")
    db.exec('CREATE TABLE audit.versions ('+columns.map(c=>'"'+c.name+'" '+(c.type==='string'?'TEXT':'INTEGER')).join(',')+')')
    const insert=db.prepare('INSERT INTO audit.versions VALUES ('+columns.map(()=>'?').join(',')+')')
    for (const row of plan.deliveries) insert.run(...columns.map(c=>row[c.name]))
    const {raw,scoped,latest}=statements(plan)
    return {raw:db.prepare(raw).all(),scoped:db.prepare(scoped).all(),latest:db.prepare(latest).all()}
  } finally { db.close() }
}

export async function main(args:string[]) {
  if(args.length===3 && args[0]==='--cleanup' && args[1]==='--semantics') {
    const state=JSON.parse(await readFile(args[2],'utf8')) as Trial
    assert(args[2]===journal(state.seed),'original receipt path required')
    return execute(state)
  }
  assert(args.length===2 && ['--local','--semantics'].includes(args[0]),'expected --local or --semantics and pilot file')
  const input=await readFile(args[1],'utf8')
  const plan=loadPilot(input)
  const proof=compare(plan,await local(plan))
  if(args[0]==='--local')return console.log('SQLite dry run',proof)
  return execute({seed:randomBytes(12).toString('hex'),account:'Semantics.dev',started:iso(),sourceHash:sha256(input),
    events:[],requests:0,senderRequests:0,deliveryBytes:Buffer.byteLength(JSON.stringify(plan.deliveries)),
    deliveryCount:plan.deliveries.length,expires:Date.now()+10*60*1000,resources:{},cleanup:{},samples:[],failures:[]},plan)
}

if(import.meta.main) await main(process.argv.slice(2))
