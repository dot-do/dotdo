// Bounded, retrospective metrics for disposed synthetic previews. No global queries.
import {readFile,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {session} from './access.ts'
const [flag,seed,time]=process.argv.slice(2)
assert(process.argv.length===5 && flag==='--semantics' && /^[a-f0-9]{24}$/.test(seed) && /^\d{13}$/.test(time))
const raw=await readFile(join(tmpdir(),'dotdo-preview-'+seed+'.json'),'utf8')
const receipt=JSON.parse(raw)
const pilot=JSON.parse(await readFile(join(tmpdir(),'dotdo-pilot-'+time+'.json'),'utf8'))
const worker='dotdo-trial-'+seed
const {created,cleanup,verified,started,namespaces=[]}=receipt
assert(receipt.seed===seed && receipt.account==='Semantics.dev' && verified && !receipt.failures.length)
assert(pilot.started<=started && Date.parse(started)-Number(time)<90000 &&
  pilot.events.some((e:{stage:string,details:{name:string}})=>e.stage==='preview ready' && e.details.name===worker))
assert(created.worker.name===worker && created.bucket.name===worker && Object.values(cleanup).every(Boolean))
assert(Date.parse(verified)>Date.parse(started) && Date.parse(verified)-Date.parse(started)<40*60000)
assert(Date.now()-Date.parse(started)<86400000 && namespaces.length<=3)
const since=new Date(Math.floor(Date.parse(started)/60000)*60000-60000).toISOString()
const until=new Date(Math.min(Date.now()-1000,Math.ceil(Date.parse(verified)/60000)*60000+120000)).toISOString()
const auth=await session()
const hex=(s:string)=>{assert(/^[a-f0-9]{32}$/.test(s));return s}
const pipeline=hex(created.pipelines.id)
const dim='datetime_geq:$s,datetime_lt:$u,'
type Entry={sum:Record<string,number>,dimensions?:{actionType:string,actionStatus:string}}
const rows:Record<string,Entry[]>={}
const failures:Record<string,string>={}
let requests=0
async function group(label:string,table:string,filter:string,fields:string,dimensions='') {
  assert(++requests<=16 && filter.length>20)
  const query='query($a:String!,$s:Time!,$u:Time!){viewer{accounts(filter:{accountTag:$a}){r:'+
    table+'(limit:'+(dimensions?'500':'1')+',filter:{'+dim+filter+'}){'+dimensions+' sum{'+fields+'}}}}}'
  const res=await fetch('https://api.cloudflare.com/client/v4/graphql',{method:'POST',redirect:'error',
    signal:AbortSignal.timeout(20000),headers:{authorization:'Bearer '+auth.token,'content-type':'application/json'},
    body:JSON.stringify({query,variables:{a:auth.account,s:since,u:until}})})
  const data=await res.json() as any
  const result=data.data?.viewer?.accounts?.[0]?.r
  if (!res.ok || data.errors?.length || !Array.isArray(result) || result.length===500) {
    failures[label]=String(data.errors?.[0]?.message||'HTTP '+res.status).replace(/[A-Za-z0-9_-]{20,}/g,'…').slice(0,160)
    return
  }
  rows[label]=result
}
await group('worker','workersInvocationsAdaptive','scriptName:"'+worker+'"','requests errors cpuTimeUs')
await group('r2','r2OperationsAdaptiveGroups','bucketName:"'+worker+'"','requests','dimensions{actionType actionStatus}')
for (const k of ['queue','dlq']) await group(k,'queueMessageOperationsAdaptiveGroups',
  'queueId:"'+hex(created[k].id)+'"','billableOperations')
await group('stream','pipelinesOperatorAdaptiveGroups','pipelineId:"'+pipeline+'",streamId_neq:""','bytesIn recordsIn')
await group('sink','pipelinesSinkAdaptiveGroups','pipelineId:"'+pipeline+'",sinkId:"'+hex(created.sinks.id)+'"',
  'bytesWritten uncompressedBytesWritten')
for(const [i,id] of namespaces.entries()) {
  const filter='namespaceId:"'+hex(id)+'"'
  await group('calls'+i,'durableObjectsInvocationsAdaptiveGroups',filter,'requests')
  await group('usage'+i,'durableObjectsPeriodicGroups',filter,'rowsRead rowsWritten duration')
}
const n=(group:string,k:string)=>{
  const value=rows[group]?.[0]?.sum?.[k]
  return Number.isFinite(value) && value>=0?value:undefined
}
const sum=(keys:string[],field:string)=>keys.length && keys.every(k=>n(k,field)!==undefined) ?
  keys.reduce((a,k)=>a+n(k,field)!,0):undefined
const total=(prefix:string,field:string)=>sum(namespaces.map((_:string,i:number)=>prefix+i),field)
const scaled=(key:string,field:string,d:number)=>n(key,field)===undefined?undefined:n(key,field)!/d
// Report only listed operations with successful status. Retain the other
// dimensions for reconciliation. One empty group is not evidence of zero.
const r2=(known:string[])=>{
  if(!rows.r2?.length)return undefined
  return rows.r2.filter(r=>r.dimensions?.actionStatus==='success' &&
    known.includes(r.dimensions.actionType)).reduce((sum,r)=>sum+r.sum.requests,0)
}
const r2A=r2(['ListBuckets','PutBucket','ListObjects','PutObject','CopyObject','CompleteMultipartUpload',
  'CreateMultipartUpload','LifecycleStorageTierTransition','ListMultipartUploads','UploadPart','UploadPartCopy',
  'ListParts','PutBucketEncryption','PutBucketCors','PutBucketLifecycleConfiguration'])
const r2B=r2(['HeadBucket','HeadObject','GetObject','UsageSummary','GetBucketEncryption','GetBucketLocation',
  'GetBucketCors','GetBucketLifecycleConfiguration'])
const usage={r2A,r2B,workerRequests:n('worker','requests'),workerCpuMs:scaled('worker','cpuTimeUs',1000),
  doRequests:total('calls','requests'),doGBSeconds:total('usage','duration'),
  sqlReads:total('usage','rowsRead'),sqlWrites:total('usage','rowsWritten'),
  queueOps:sum(['queue','dlq'],'billableOperations'),
  transformGB:scaled('stream','bytesIn',1e9)||undefined,jsonSinkGB:scaled('sink','uncompressedBytesWritten',1e9)||undefined}
const report={started:pilot.started,source:'Cloudflare scoped GraphQL aggregates. May be sampled or delayed. Missing rows remain unknown. R2 uses successful listed operations only. Zero ingress with nonempty sink is inconsistent.',
  inventorySHA256:createHash('sha256').update(raw).digest('hex'),since,until,readAt:new Date().toISOString(),
  requests,failures,rows,usage}
const path=join(tmpdir(),'dotdo-meters-'+time+'-'+Date.now()+'.json')
await writeFile(path,JSON.stringify(report,null,2)+'\n',{mode:0o600,flag:'wx'})
console.log(path,{requests,failures,usage,counts:Object.fromEntries(Object.entries(rows).map(([k,v])=>[k,v.length]))})
