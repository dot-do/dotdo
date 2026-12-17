// Bounded, retrospective metrics for disposed synthetic previews. No global queries.
// Optional trailing --diagnose after a 15-minute settling period. The extra
// grouped reads never substitute for the original meter observations.
import {readFile,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {session} from './access.ts'
import {captureEndurance,confirmEndurance,isEndurance,measured,type Entry} from './usage.ts'
const [flag,seed,time,extra]=process.argv.slice(2)
const diagnose=extra==='--diagnose'
assert(process.argv.length===(diagnose?6:5) && flag==='--semantics' && /^[a-f0-9]{24}$/.test(seed) && /^\d{13}$/.test(time))
const raw=await readFile(join(tmpdir(),'dotdo-preview-'+seed+'.json'),'utf8')
const receipt=JSON.parse(raw)
const pilotRaw=await readFile(join(tmpdir(),'dotdo-pilot-'+time+'.json'),'utf8')
const pilot=JSON.parse(pilotRaw)
const worker='dotdo-trial-'+seed
const endurance=receipt.profile!==undefined || isEndurance(pilot)
if (endurance) assert(diagnose,'endurance requires archived evidence and --diagnose')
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
assert(end>start && (endurance || end-start<40*60000) && end<=now && now-start<86400000)
assert(Array.isArray(namespaces) && [0,2,3].includes(namespaces.length) && new Set(namespaces).size===namespaces.length)
namespaces.forEach(hex)
if (diagnose) {
  assert(now-end>=15*60000,'wait 15 minutes after verified teardown')
  // Bind the private identities to an independently archived synthetic trial.
  const evidence=JSON.parse(await readFile(join(import.meta.dirname,
    '../../../poc/mutation-parquet/handoff/evidence/pilot-'+time+'.json'),'utf8'))
  assert(evidence.inventory.inventorySHA256===digest(raw) && evidence.inventory.pilotSHA256===digest(pilotRaw),
    'trial fingerprint mismatch')
  if (endurance) {
    assert.deepEqual(evidence,captureEndurance(pilotRaw,raw),'endurance artifact mismatch')
    confirmEndurance(evidence)
  }
}
const since=new Date(Math.floor(start/60000)*60000-60000).toISOString()
const until=new Date(Math.min(now-1000,Math.ceil(end/60000)*60000+120000)).toISOString()
const auth=await session()
const pipeline=hex(created.pipelines.id)
type Probe={dimension:'namespaceId'|'scriptName',ids:string[],minute?:boolean}
const rows:Record<string,Entry[]>={}
const failures:Record<string,string>={}
const diagnostics:Record<string,{since:string,until:string,querySHA256:string,matched:number,expected:number,
  sums:(Record<string,number>|null)[]}>={}
const queries:Record<string,{since:string,until:string,querySHA256:string,responseSHA256?:string}>={}
let requests=0, stopped=false
async function group(label:string,table:string,filter:string,fields:string,probe?:Probe,wide=false) {
  if (stopped) {failures[label]='not attempted after provider refusal';return}
  assert(++requests<=16 && filter.length>20 && !queries[label])
  const dim=probe?.minute?'datetimeMinute':'datetime'
  const dimensions=probe?'dimensions{'+probe.dimension+'}':label==='r2'?'dimensions{actionType actionStatus}':''
  const limit=probe?probe.ids.length+1:dimensions?500:1
  const query='query($a:String!,$s:Time!,$u:Time!){viewer{accounts(filter:{accountTag:$a}){r:'+
    table+'(limit:'+limit+',filter:{'+dim+'_geq:$s,'+dim+'_lt:$u,'+filter+'}){'+dimensions+' sum{'+fields+'}}}}}'
  const s=wide?new Date(Math.floor(start/3600000)*3600000).toISOString():since
  const u=wide?new Date(Math.min(Math.floor(now/60000)*60000,Math.ceil(end/3600000)*3600000)).toISOString():until
  queries[label]={since:s,until:u,querySHA256:digest(query)}
  const sums:(Record<string,number>|null)[]=probe?probe.ids.map(()=>null):[]
  if (probe) diagnostics[label]={since:s,until:u,querySHA256:digest(query),matched:0,expected:sums.length,sums}
  try {
    const res=await fetch('https://api.cloudflare.com/client/v4/graphql',{method:'POST',redirect:'error',
      signal:AbortSignal.timeout(20000),headers:{authorization:'Bearer '+auth.token,'content-type':'application/json'},
      body:JSON.stringify({query,variables:{a:auth.account,s,u}})})
    if ([401,403,429].includes(res.status)) stopped=true
    const reader=res.body?.getReader()
    assert(reader,'missing response')
    const chunks:Buffer[]=[]
    let length=0
    try {
      for (;;) {
        const {done,value}=await reader.read()
        if (done) break
        length+=value.byteLength
        assert(length<=1<<20,'oversized response')
        chunks.push(Buffer.from(value))
      }
    } finally {await reader.cancel().catch(()=>{})}
    const body=Buffer.concat(chunks,length).toString('utf8')
    queries[label].responseSHA256=digest(body)
    const data=JSON.parse(body)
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
        if (!Number.isFinite(value) || value<0 || value>Number.MAX_SAFE_INTEGER) throw Error()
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
        if (entries.some(e=>e.dimensions?.actionType===actionType && e.dimensions?.actionStatus===actionStatus)) throw Error()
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
    'scriptName:"'+worker+'"',endurance && !wide ? 'requests errors':'requests errors cpuTimeUs',script,wide)
  if (namespaces.length) {
    const probe:Probe={dimension:'namespaceId',ids:namespaces,minute:true}
    const filter='namespaceId_in:'+JSON.stringify(namespaces)
    await group('callsWide','durableObjectsInvocationsAdaptiveGroups',filter,'requests',probe,true)
    await group('usageWide','durableObjectsPeriodicGroups',filter,'rowsRead rowsWritten duration',probe,true)
  } else failures.namespaces='receipt lacks namespace IDs'
}
const usage=measured(rows,namespaces.length)
const unknown=Object.entries(usage).filter(([,v])=>v===null).map(([k])=>k)
const report={started:pilot.started,source:'Cloudflare scoped GraphQL aggregates. May be sampled or delayed. Missing rows remain unknown. R2 uses successful listed operations only. Zero ingress with nonempty sink is inconsistent.',
  inventorySHA256:digest(raw),since,until,readAt:new Date().toISOString(),
  requests,queries,failures,rows,usage,unknown,...(endurance && {profile:'endurance',pilotSHA256:digest(pilotRaw)}),
  ...(diagnose && {diagnostics})}
const path=join(tmpdir(),'dotdo-meters-'+time+'-'+Date.now()+'.json')
await writeFile(path,JSON.stringify(report,null,2)+'\n',{mode:0o600,flag:'wx'})
console.log(path,{requests,failures,usage,...(diagnose && {diagnostics}),counts:Object.fromEntries(Object.entries(rows).map(([k,v])=>[k,v.length]))})
