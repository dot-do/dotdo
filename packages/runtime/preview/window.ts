// An authenticated, single-space admission. No shared buckets or production
// requests. Invocation requires the explicit account, duration, arm and pair ID.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash,randomBytes} from 'node:crypto'
import {createReadStream} from 'node:fs'
import {mkdir,mkdtemp,readFile,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {setTimeout as sleep} from 'node:timers/promises'
import {sha256} from 'digital-objects/durable-contract'
import {connect} from '../src/client.ts'
import {identity,type Space} from '../src/definition.ts'
import {summarizeTrial} from '../src/telemetry-model.ts'
import {auditFrontiers,emptyHttp,environment,windowHttp,type Sample} from './frontiers.ts'
import {PollWitness,cadenceBinding,windowResponse} from './wire.ts'
import {runTrial} from '../bench/sustained.ts'
import {withPreview,type Preview} from './cloud.ts'
import {admission,controllerPlan,guard} from './limits.ts'

const [flag,duration,variant,campaignId]=process.argv.slice(2)
assert(process.argv.length===6 && flag==='--semantics' && /^(120|3600)$/.test(duration) &&
  ['control','compact'].includes(variant) && /^[a-z0-9-]{1,40}$/.test(campaignId),
  'node preview/window.ts --semantics 120|3600 control|compact campaign-id')
const measuredObserver=process.env.DOTDO_TRIAL_DIAGNOSTICS==='1'
const profile=admission(Number(duration))
const {limits}=profile
const {rolls}=controllerPlan(limits.offerSeconds)
const optimized=variant==='compact'
const space:Space={tenant:'synthetic',env:'preview',ns:'window.bench.example',branch:'main',
  variant:'control',owners:['writer-0'],order:'strict'}
const key=randomBytes(32).toString('hex')
const start=Date.now()
const id=['hosted',variant,duration,start].join('-')
const expires=start+limits.seconds*1000
const definition={expires,spaces:[space],projectors:1 as const,intake:'checkpoint' as const,
  ...(optimized && {transport:'journal' as const,shards:1 as const,parallelReads:4 as const,overlap:true}),
  principals:[{hash:sha256(key),actor:'writer',session:'window',scopes:[space],write:true,operate:true}]}
const dir=await mkdtemp(join(tmpdir(),'dotdo-window-'+id+'-'))
const git=(path:string)=>execFileSync('git',['-C',path,'rev-parse','HEAD'],{cwd:import.meta.dirname,encoding:'utf8'}).trim()
const filename=join(tmpdir(),'dotdo-pilot-'+start+'.json')
const revision={dotdo:git('../../..'),primitives:git('../../../../primitives.org.ai'),
  controller:sha256(await readFile(join(import.meta.dirname,'cloud.ts'),'utf8')),
  access:sha256(await readFile(join(import.meta.dirname,'access.ts'),'utf8')),
  sessionProcess:sha256(await readFile(join(import.meta.dirname,'session-process.ts'),'utf8')),
  sessionHelper:sha256(await readFile(join(import.meta.dirname,'../../../poc/mutation-parquet/transport/pipeline-session.mjs'),'utf8')),
  driver:sha256(await readFile(join(import.meta.dirname,'../bench/driver.ts'),'utf8')),
  sustained:sha256(await readFile(join(import.meta.dirname,'../bench/sustained.ts'),'utf8')),
  frontiers:sha256(await readFile(join(import.meta.dirname,'frontiers.ts'),'utf8')),
  cadence:'every-eligible-v1',cadenceSha256:'',
  ...(measuredObserver && {stallWitness:sha256(await readFile(join(import.meta.dirname,'../bench/stall-witness.ts'),'utf8'))}),
  wire:sha256(await readFile(join(import.meta.dirname,'wire.ts'),'utf8')),
  checker:sha256(await readFile(join(import.meta.dirname,'cadence.ts'),'utf8')),
  runner:sha256(await readFile(import.meta.filename,'utf8')),bundle:''}
const stats={requests:0,mutations:0,bytes:0,queryReads:0,queryBytes:0,retries:0,mutationRetries:0,denials:0,
  applicationErrors:0,transportErrors:0,managedPolls:0}
const events:{time:string,stage:string,details:unknown}[]=[]
const report={scenario:'endurance-'+variant,campaignId,started:new Date(start).toISOString(),...profile,
  dotdo:revision.dotdo,primitives:revision.primitives,stats,events}
async function record(stage:string,details:unknown={}) {
  events.push({time:new Date().toISOString(),stage,details})
  await writeFile(filename,JSON.stringify(report,null,2)+'\n',{mode:0o600,flush:true})
  console.log(new Date().toISOString(),stage)
}
const budget=()=>guard(limits,{requests:stats.requests,mutations:stats.mutations,bytes:stats.bytes,
  queryReads:stats.queryReads},expires)
let limited=false
const probes=emptyHttp()
let witness:PollWitness
const diagnostics={noReply:{} as Record<string,number>,timeouts:{} as Record<string,number>,statuses:{} as Record<string,number>,
  terminalGets:0,terminalGetMs:0,initialGets:0,initialGetMs:0}
function increment(group:Record<string,number>,key:string) {group[key]=(group[key]??0)+1}
const transport=(probe:boolean):typeof fetch=>async (url,init)=>{
  function count(key:keyof typeof probes,n=1) {
    stats[key]+=n
    if(probe) probes[key]+=n
  }
  const pathname=new URL(String(url)).pathname
  const poll=witness.begin(pathname,init?.body)
  const op=pathname.replace('/v1/','')
  assert(/^[a-z-]+$/.test(op),'unexpected application route')
  const response=await windowResponse(url,init!,{
    before(i) {
      assert(!limited,'account limited')
      count('requests')
      count('bytes',Buffer.byteLength(String(init?.body??'')))
      if (pathname==='/v1/mutate') stats.mutations++
      if (i) {
        count('retries')
        if (pathname==='/v1/mutate') stats.mutationRetries++
      }
      budget()
      if (poll) poll.attempts++
    },
    after(status){ increment(diagnostics.statuses,op+'-'+status) },
    failure(kind) {
      if(kind==='timeout') increment(diagnostics.timeouts,op)
      increment(diagnostics.noReply,op+'-'+kind)
    },
    transient(){ count('transportErrors') }
  })
  if (response.status===429) { limited=true; await response.body?.cancel(); throw Error('account limited') }
  if (response.status===403) count('denials')
  else if (!response.ok) count('applicationErrors')
  if (response.ok && /^\/v1\/query(-session)?$/.test(pathname)) {
    const body=await response.clone().json() as {stats:{reads:number,bytes:number}}
    stats.queryReads+=body.stats.reads
    stats.queryBytes+=body.stats.bytes
    budget()
  }
  if(poll) await witness.finish(poll,response)
  return response
}

let passed=false
async function execute(ctx:Preview) {
  const state=JSON.parse(await readFile(ctx.receipt,'utf8'))
  const upload=state.events.find((e:string)=>e.includes('bundle '))?.split(' ').at(-1)
  assert(typeof upload==='string' && /^[0-9a-f]{64}$/.test(upload))
  revision.bundle=upload
  revision.cadenceSha256=cadenceBinding(revision)
  await record('preview ready',{name:ctx.name,revision})
  // H5/H7 exhausted first-call retries during route and binding propagation.
  // Both arms use the same allowance within the original expiring grant.
  await sleep(60000)
  witness=new PollWitness()
  const app=connect(ctx.url,key,transport(false))
  const observer=connect(ctx.url,key,transport(true)).owner(identity(space),space.owners[0])
  const before=await app.telemetry(space,space.owners[0])
  const keys=new Set<string>()
  const stored=new Set<string>()
  await mkdir(join(dir,'inbox'),{mode:0o700})
  // Keep calls inline so status round trips consume both the actual request
  // allowance and the clock used by the authorized-read endpoint.
  const samples:Sample[]=[]
  const now=witness.now
  async function observe(kind:Sample['kind'],reply:Awaited<ReturnType<typeof app.advance>>) {
    const before={...probes}
    const sent=now(),sentUTC=Date.now()
    let status:Sample['status']=null
    try { status=await observer.status() }
    catch { throw Error('owner_status_failed') }
    finally {
      const received=now(),receivedUTC=Date.now()
      const http=emptyHttp()
      for(const k of Object.keys(http) as (keyof typeof http)[]) http[k]=probes[k]-before[k]
      samples.push({kind,pin:reply.pin,sent,sentUTC,received,receivedUTC,http,status})
    }
    return reply
  }
  const client={...app,
    measureSync:async(...args:Parameters<typeof app.measureSync>)=>observe('sync',await app.measureSync(...args)),
    advance:async(...args:Parameters<typeof app.advance>)=>{
      const [scope,options]=args
      // Verify every available managed prefix on the same pass as the
      // journal suffix, even before the independent observer sees a roll.
      if (optimized && !options?.failBeforeHead) {
        stats.managedPolls++
        const reply=await app.advance(scope,{...options,managed:true})
        return observe('advance',reply)
      }
      return observe('advance',await app.advance(...args))
    },
  }
  const archive={
    list:async()=>{
      const files=await ctx.list()
      assert(files.length<=rolls,'sink roll limit')
      for (const {key} of files) keys.add(key)
      return files.map(f=>f.key)
    },
    read:async(name:string)=>{
      assert(keys.has(name) && /^inbox\/[a-z0-9-]+\.json(?:\.gz)?$/i.test(name))
      const started=performance.now()
      const bytes=await ctx.read(name)
      const stage=stored.has(name)?'terminal':'initial'
      diagnostics[stage==='terminal'?'terminalGets':'initialGets']++
      diagnostics[stage==='terminal'?'terminalGetMs':'initialGetMs']+=performance.now()-started
      if (!stored.has(name)) {
        await writeFile(join(dir,name),bytes,{flag:'wx',mode:0o600,flush:true})
        stored.add(name)
      } else assert((await readFile(join(dir,name))).equals(bytes),'changed sink object')
      return bytes
    }
  }
  let next=Date.now()+60000
  const evidencePath=join(dir,'evidence.sqlite')
  const result=await runTrial({id,campaignId,variant,revision,space,client,archive,evidencePath,format:'pipeline',diagnostics:measuredObserver,
    projectors:1,readSession:optimized,rate:limits.rate,ramp:[1,2,5,10],intervalMs:limits.intervalMs,seconds:limits.offerSeconds,
    recoveryHours:24,maxOffered:limits.offerSeconds,maxCalls:limits.clientRequests,maxArchiveBytes:limits.maxArchiveBytes,
    maxEvidenceBytes:limits.maxEvidenceBytes,guard({offered,calls,archiveBytes}){
      budget()
      assert(!limited && calls+samples.length<=limits.clientRequests && archiveBytes<=limits.maxArchiveBytes)
      if (Date.now()>next) {
        next=Date.now()+60000
        console.log(new Date().toISOString(),{offered,calls,archiveBytes,rolls:keys.size})
      }
    }})
  // Preserve status evidence even when the closing telemetry call fails.
  const after=await app.telemetry(space,space.owners[0]).catch(()=>null)
  const hash=createHash('sha256')
  for await(const chunk of createReadStream(evidencePath)) hash.update(chunk)
  const evidenceSha256=hash.digest('hex')
  const sidecar=JSON.stringify({schema:2,evidenceSha256,samples,calls:witness.calls})+'\n'
  await writeFile(join(dir,'frontiers.json'),sidecar,{flag:'wx',mode:0o600,flush:true})
  await record('transport observations',diagnostics)
  if(!after) {
    await record('incomplete observation',{reason:'closing_telemetry',frontiersSha256:sha256(sidecar),evidenceSha256,
      samples:samples.length,failedSamples:samples.filter(s=>!s.status).length,frontierRequests:probes.requests})
    throw Error('closing_telemetry')
  }
  const proof={...result,evidencePath:'evidence.sqlite',sha256:evidenceSha256,http:windowHttp(stats,probes),
    sql:summarizeTrial([before],[after]),environment:environment+sha256(sidecar)}
  await writeFile(join(dir,'result.json'),JSON.stringify(proof,null,2)+'\n',{flag:'wx',mode:0o600})
  // Failure diagnostics can carry application values. Retain them privately.
  const summary={...proof,http:stats,failures:result.failures.map(f=>({stage:f.stage,at:f.at,messageSHA256:sha256(f.message)}))}
  await record('bounded window',summary)
  const frontiers=await auditFrontiers(dir)
  await record('owner frontiers',frontiers)
  passed=result.pass && frontiers.pass
  console.log({verified:result.verified,pass:passed,benchmarkPass:result.pass,frontierPass:frontiers.pass,p99Ms:result.p99Ms,pending:result.oldestPendingMs,
    interrupted:result.interrupted,recovered:result.recoveredUnderLoad,issues:summary.failures.map(f=>f.stage)})
}
console.log('Evidence',filename,dir)
await record('started',{limits})
try {
  await withPreview(definition,execute,limits.offerSeconds===3600?'endurance-hour':'endurance')
  await record('verified teardown',{passed})
  if (!passed) process.exitCode=1
} catch (error) {
  if(!events.some(e=>e.stage==='transport observations')) await record('transport observations',diagnostics)
  await record('rejected',{message:'incomplete endurance trial'})
  throw error
}
