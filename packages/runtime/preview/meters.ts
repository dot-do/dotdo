// Bounded, retrospective metrics for disposed synthetic previews. No global queries.
// Optional trailing --diagnose after a 15-minute settling period. The extra
// grouped reads never substitute for the original meter observations.
import {readFile,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {session} from './access.ts'
const [flag,seed,time,extra]=process.argv.slice(2)
const diagnose=extra==='--diagnose'
assert(process.argv.length===(diagnose?6:5) && flag==='--semantics' && /^[a-f0-9]{24}$/.test(seed) && /^\d{13}$/.test(time))
const raw=await readFile(join(tmpdir(),'dotdo-preview-'+seed+'.json'),'utf8')
const receipt=JSON.parse(raw)
const pilotRaw=await readFile(join(tmpdir(),'dotdo-pilot-'+time+'.json'),'utf8')
const pilot=JSON.parse(pilotRaw)
const worker='dotdo-trial-'+seed
const {created,cleanup,verified,started}=receipt
const namespaces:string[]=receipt.namespaces??[]
const digest=(s:string)=>createHash('sha256').update(s).digest('hex')
const hex=(s:string)=>{assert(typeof s==='string' && /^[a-f0-9]{32}$/.test(s));return s}
const now=Date.now(),start=Date.parse(started),end=Date.parse(verified)
assert(receipt.seed===seed && receipt.account==='Semantics.dev' && verified && !receipt.failures.length)
assert(Math.abs(Date.parse(pilot.started)-Number(time))<100 && Date.parse(pilot.started)<=start && start-Number(time)<90000 &&
  pilot.events.some((e:{stage:string,details:{name:string}})=>e.stage==='preview ready' && e.details.name===worker))
assert(created.worker.name===worker && created.bucket.name===worker && Object.values(cleanup).every(x=>x===true))
for (const kind of ['worker','classes','bucket','queue','dlq','streams','sinks','pipelines']) assert(cleanup[kind]===true)
for (const kind of ['queue','dlq','streams','sinks','pipelines']) {
  const name=kind==='queue'||kind==='dlq'?worker+'-'+kind:'dd_'+seed+'_'+kind
  assert(created[kind].name===name)
  hex(created[kind].id)
}
assert(end>start && end-start<40*60000 && end<=now && now-start<86400000)
assert(Array.isArray(namespaces) && [0,2,3].includes(namespaces.length) && new Set(namespaces).size===namespaces.length)
namespaces.forEach(hex)
if (diagnose) {
  assert(now-end>=15*60000,'wait 15 minutes after verified teardown')
  // Bind the private identities to an independently archived synthetic trial.
  const evidence=JSON.parse(await readFile(join(import.meta.dirname,
    '../../../poc/mutation-parquet/handoff/evidence/pilot-'+time+'.json'),'utf8'))
  assert(evidence.inventory.inventorySHA256===digest(raw) && evidence.inventory.pilotSHA256===digest(pilotRaw),
    'trial fingerprint mismatch')
}
const since=new Date(Math.floor(start/60000)*60000-60000).toISOString()
const until=new Date(Math.min(now-1000,Math.ceil(end/60000)*60000+120000)).toISOString()
const auth=await session()
const pipeline=hex(created.pipelines.id)
type Entry={sum:Record<string,number>,dimensions?:{actionType:string,actionStatus:string}}
type Probe={dimension:'namespaceId'|'scriptName',ids:string[],minute?:boolean}
const rows:Record<string,Entry[]>={}
const failures:Record<string,string>={}
const diagnostics:Record<string,{since:string,until:string,querySHA256:string,matched:number,expected:number,
  sums:(Record<string,number>|null)[]}>={}
let requests=0
async function group(label:string,table:string,filter:string,fields:string,probe?:Probe,wide=false) {
  assert(++requests<=16 && filter.length>20)
  const dim=probe?.minute?'datetimeMinute':'datetime'
  const dimensions=probe?'dimensions{'+probe.dimension+'}':label==='r2'?'dimensions{actionType actionStatus}':''
  const limit=probe?probe.ids.length+1:dimensions?500:1
  const query='query($a:String!,$s:Time!,$u:Time!){viewer{accounts(filter:{accountTag:$a}){r:'+
    table+'(limit:'+limit+',filter:{'+dim+'_geq:$s,'+dim+'_lt:$u,'+filter+'}){'+dimensions+' sum{'+fields+'}}}}}'
  const s=wide?new Date(Math.floor(start/3600000)*3600000).toISOString():since
  const u=wide?new Date(Math.min(Math.floor(now/60000)*60000,Math.ceil(end/3600000)*3600000)).toISOString():until
  const sums:(Record<string,number>|null)[]=probe?probe.ids.map(()=>null):[]
  if (probe) diagnostics[label]={since:s,until:u,querySHA256:digest(query),matched:0,expected:sums.length,sums}
  try {
    const res=await fetch('https://api.cloudflare.com/client/v4/graphql',{method:'POST',redirect:'error',
      signal:AbortSignal.timeout(20000),headers:{authorization:'Bearer '+auth.token,'content-type':'application/json'},
      body:JSON.stringify({query,variables:{a:auth.account,s,u}})})
    const data=await res.json() as any
    const accounts=data?.data?.viewer?.accounts
    const result=accounts?.[0]?.r
    // Preserve comparable error fingerprints without API messages, raw IDs or queries.
    if (!res.ok || data?.errors?.length) {
      failures[label]='HTTP '+res.status+' provider error '+digest(JSON.stringify(data?.errors??null)).slice(0,16)
      return
    }
    if (!Array.isArray(accounts) || accounts.length!==1 || !Array.isArray(result) ||
        result.length>limit || (limit>1 && result.length===limit)) {
      failures[label]='missing account or invalid or truncated groups'
      return
    }
    const entries:Entry[]=[]
    for (const row of result) {
      const sum:Record<string,number>={}
      for (const field of fields.split(' ')) {
        const value=row?.sum?.[field]
        if (!Number.isFinite(value) || value<0) throw Error()
        sum[field]=value
      }
      if (probe) {
        const index=probe.ids.indexOf(row?.dimensions?.[probe.dimension])
        if (index<0 || sums[index]) throw Error()
        sums[index]=sum
      } else if (label==='r2') {
        const {actionType,actionStatus}=row.dimensions
        if (![actionType,actionStatus].every(v=>typeof v==='string' &&
          /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(v) && !/[A-Fa-f0-9]{24}/.test(v))) throw Error()
        entries.push({sum,dimensions:{actionType,actionStatus}})
      } else entries.push({sum})
    }
    if (probe) {
      diagnostics[label].matched=sums.filter(Boolean).length
      if (sums.includes(null)) failures[label]='incomplete diagnostic groups'
    } else rows[label]=entries
  } catch {
    sums.fill(null)
    failures[label]='request failed or invalid response'
  }
}
await group('worker','workersInvocationsAdaptive','scriptName:"'+worker+'"','requests errors cpuTimeUs')
await group('r2','r2OperationsAdaptiveGroups','bucketName:"'+worker+'"','requests')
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
if (diagnose) {
  const script:Probe={dimension:'scriptName',ids:[worker]}
  for (const wide of [false,true]) await group(wide?'workerWide':'workerGrouped','workersInvocationsAdaptive',
    'scriptName:"'+worker+'"','requests errors cpuTimeUs',script,wide)
  if (namespaces.length) {
    const probe:Probe={dimension:'namespaceId',ids:namespaces,minute:true}
    const filter='namespaceId_in:'+JSON.stringify(namespaces)
    await group('callsWide','durableObjectsInvocationsAdaptiveGroups',filter,'requests',probe,true)
    await group('usageWide','durableObjectsPeriodicGroups',filter,'rowsRead rowsWritten duration',probe,true)
  } else failures.namespaces='receipt lacks namespace IDs'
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
  inventorySHA256:digest(raw),since,until,readAt:new Date().toISOString(),
  requests,failures,rows,usage,...(diagnose && {diagnostics})}
const path=join(tmpdir(),'dotdo-meters-'+time+'-'+Date.now()+'.json')
await writeFile(path,JSON.stringify(report,null,2)+'\n',{mode:0o600,flag:'wx'})
console.log(path,{requests,failures,usage,...(diagnose && {diagnostics}),counts:Object.fromEntries(Object.entries(rows).map(([k,v])=>[k,v.length]))})
