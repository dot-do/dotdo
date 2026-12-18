import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {appendFileSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import test from 'node:test'
import {connect} from '../src/client.ts'
import {identity} from '../src/definition.ts'
import {captureEndurance,confirmEndurance} from './usage.ts'
import {admission} from './limits.ts'
import {auditFrontiers,emptyHttp,environment,stablePending,verifySamples,windowHttp,type Sample} from './frontiers.ts'

const hash=(data:string|Buffer)=>createHash('sha256').update(data).digest('hex')
const start=1700000000000
const scope={tenant:'synthetic',env:'preview',ns:'window.bench.example',variant:'control',branch:'main'}
const requestBytes=Buffer.byteLength(JSON.stringify({scope,owner:'writer-0'}))
const route={...scope,owner:'writer-0',obj:'e'.repeat(64),gen:1,epoch:1}
const empty={...route,seq:'0',digest:'0'.repeat(64)}
function fixture(delay=5000) {
  const payload={...route,seq:'1',ts:start+1000,prev:empty.digest}
  const digest=hash(JSON.stringify(payload))
  const head={...route,seq:'1',digest}
  const pin=(h:typeof head)=>({scope,heads:[h],commit:hash(h.digest)})
  const history=[{head,ts:payload.ts,queryMs:start+3000,sentUTC:start+950,receivedUTC:start+1050}]
  const probes=[start+100,start+2000,start+delay]
  const samples:Sample[]=probes.map((received,i)=>{
    const committed=i?head:empty
    const audited=i===2?head:empty
    const retries=i===1?1:0
    return {sent:received-25,sentUTC:received-25,received,receivedUTC:received,
      kind:i===1?'advance':'sync',pin:pin(committed),
      http:{...emptyHttp(),requests:1+retries,bytes:requestBytes*(1+retries),retries,transportErrors:retries},
      status:{committed,delivered:committed,published:committed,audited,receipts:i?1:0,pending:i===1?1:0}}
  })
  const projections=probes.map(x=>x+1)
  const cuts=probes.slice(1).map((x,i)=>({began:x-500,observed:x+1000,observedUTC:x+1000,
    at:x+1200,final:!!i,target:pin(head)}))
  return {samples,trial:{history,cuts,projections,start,seconds:120,offer:start+500},raw:JSON.stringify({...payload,digest})}
}

test('wait for explicit coverage even when a later status has no pending work',()=>{
  const {samples,trial}=fixture()
  assert.deepEqual(verifySamples(samples,trial),{covered:1,probeMs:75,maxPending:1,maxAuditAgeMs:4000,maxPendingAgeMs:4000,earlyPending:null,latePending:null})
  samples[1].status!.audited=samples[1].status!.committed
  samples[1].status!.pending=0
  assert.equal(verifySamples(samples,trial).maxAuditAgeMs,1000)
})

test('reject lost status, old pins, incorrect routes and debt, clock drift, regression and incomplete drain',()=>{
  const reject=(change:(s:Sample[])=>unknown,why:RegExp)=>{
    const {samples,trial}=fixture()
    change(samples)
    assert.throws(()=>verifySamples(samples,trial),why)
  }
  reject(s=>s.splice(1,1),/sample_count/)
  reject(s=>s[1].status=null,/status_failed/)
  reject(s=>s[1].pin=s[0].pin,/pin/)
  reject(s=>s[1].status!.committed={...s[1].status!.committed,epoch:2},/head/)
  reject(s=>s[1].status!.pending=0,/pending/)
  reject(s=>s[1].receivedUTC+=30,/sample_clock/)
  reject(s=>{s[1].sentUTC+=11;s[1].receivedUTC+=11},/sample_clock/)
  reject(s=>s[2].status!.delivered=empty,/head/)
  reject(s=>{s[2].status!.audited=empty;s[2].status!.pending=1},/incomplete/)
})

function save(dir:string,delay:number) {
  const {samples,trial,raw}=fixture(delay)
  const {history:[p],cuts,projections}=trial
  const file=join(dir,'evidence.sqlite')
  const db=new DatabaseSync(file)
  const fixed={format:'pipeline',version:3,clock:'utc-endpoints-v1',owners:1,maxCalls:600,intervalMs:15000,pendingBudgetMs:90000}
  const result={startedAt:new Date(start).toISOString(),pass:true,scored:false,exact:true,clockUncertain:false,
    verified:1,accepted:1,seconds:120,cuts:2,fixed,evidencePath:file}
  try {
    db.exec('CREATE TABLE events(at,kind,value);CREATE TABLE journal(idx,seq,digest,commitMs,raw,queryMs);'+
      'CREATE TABLE arrivals(idx,sentUTC,receivedUTC,receipt);')
    const add=db.prepare('INSERT INTO events VALUES(?,?,?)')
    add.run(trial.offer,'offer',JSON.stringify({start:trial.offer}))
    for(const at of projections) add.run(at,'projection','{}')
    for(const cut of cuts) add.run(cut.at,'cut',JSON.stringify(cut))
    add.run(start+delay+3000,'result',JSON.stringify(result))
    db.prepare('INSERT INTO journal VALUES(0,1,?,?,?,?)').run(p.head.digest,p.ts,raw,p.queryMs)
    db.prepare('INSERT INTO arrivals VALUES(0,?,?,?)').run(p.sentUTC,p.receivedUTC,JSON.stringify(p.head))
  } finally { db.close() }
  const bytes=readFileSync(file)
  const sha256=hash(bytes)
  const body=JSON.stringify({schema:1,evidenceSha256:sha256,samples})
  const status={...emptyHttp(),requests:4,retries:1,transportErrors:1,bytes:requestBytes*4}
  const http=windowHttp({...status,requests:24,bytes:1400},status)
  assert.equal(http.requests,20)
  assert.equal(http.retries,0)
  const proof={...result,evidencePath:'evidence.sqlite',evidenceBytes:bytes.length,http,sha256,environment:environment+hash(body)}
  writeFileSync(join(dir,'frontiers.json'),body)
  writeFileSync(join(dir,'result.json'),JSON.stringify(proof))
  return proof
}

for(const delay of [91000,91001]) test('verify immutable offline evidence with a confirmation at '+(delay-1000)+' ms',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'frontier-test-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const report=save(dir,delay)
  const before=readFileSync(join(dir,'evidence.sqlite'))
  const proof=await auditFrontiers(dir)
  assert.equal(proof.reason,delay===91000?null:'audit_age')
  assert.equal(proof.pass,delay===91000)
  assert.equal(proof.frontierRequests,4)
  assert.equal(proof.frontierRetries,1)
  assert.equal(proof.requests,24)
  assert(!JSON.stringify(proof).includes(route.obj))
  assert.deepEqual(readFileSync(join(dir,'evidence.sqlite')),before)
  const write=()=>writeFileSync(join(dir,'result.json'),JSON.stringify(report))
  report.http.totalRequests++
  write()
  assert.equal((await auditFrontiers(dir)).reason,'total_http')
  report.http.totalRequests--
  report.accepted++
  write()
  assert.equal((await auditFrontiers(dir)).reason,'result')
  report.accepted--
  write()
  const evidence=join(dir,'evidence.sqlite')
  const changed=Buffer.from(before)
  changed[changed.length-1]^=1
  writeFileSync(evidence,changed)
  assert.equal((await auditFrontiers(dir)).reason,'database_hash')
  writeFileSync(evidence,before)
  appendFileSync(join(dir,'frontiers.json'),'\n')
  assert.equal((await auditFrontiers(dir)).reason,'binding')
})

test('one-hour pending tolerance uses published workload cadence and requires both means',()=>{
  assert(stablePending(120,null,null))
  assert(stablePending(3600,1,16))
  assert(!stablePending(3600,1,16.001))
  assert(!stablePending(3600,null,0))
  assert(!stablePending(3600,0,null))
})

// In-memory pilot envelope, with no deployment, external call or archived output.
test('redacted successful and failed receipts retain additive status traffic for delayed usage',()=>{
  const seed='a'.repeat(24),worker='dotdo-trial-'+seed
  const created=Object.fromEntries(['bucket','worker','pipelines','streams','sinks','queue','dlq'].map((kind,i)=>{
    const name=i<2?worker:i>=5?worker+'-'+kind:'dd_'+seed+'_'+kind
    return [kind,{name,...(i>=2 && {id:String(i).padStart(32,'0')}),created:new Date(start+3).toISOString()}]
  }))
  const revision={dotdo:'b'.repeat(40),primitives:'c'.repeat(40),frontiers:hash('f'),driver:hash('d'),
    runner:hash('r'),sustained:hash('s'),bundle:hash('b')}
  const profile=admission(120)
  const {limits}=profile
  const state={profile:'endurance',account:'Semantics.dev',seed,created,started:new Date(start+1).toISOString(),
    verified:new Date(start+200000).toISOString(),expires:start+limits.seconds*1000,failures:[],requests:100,bytesRead:505,
    namespaces:['1','2','3'].map(n=>n.repeat(32)),counts:{beforeCleanup:60,objectsDeleted:12,objectsConfirmed:12,objectBytes:1500},
    purge:{count:12,bytes:1500,remaining:hash('[]')},cleanup:Object.fromEntries(
      [...Object.keys(created),'classes','consumer','notifications','cron'].map(k=>[k,true])),
    events:['t bundle '+revision.bundle,'t endurance cleanup starting','t cleanup verified']}
  const fixed={format:'pipeline',order:'strict',owners:1,ownersHash:hash('["writer-0"]'),projectors:1,
    maxCalls:limits.clientRequests,maxArchiveBytes:limits.maxArchiveBytes,maxEvidenceBytes:limits.maxEvidenceBytes,
    intervalMs:15000,offerSeconds:120,maxOffered:120}
  const stats={requests:210,mutations:132,bytes:25000,queryReads:55}
  const event=(stage:string,details:unknown,ms:number)=>({stage,time:new Date(start+ms).toISOString(),details})
  const campaignId='fixture'
  for(const pass of [false,true]) {
    const bounded={revision,id:'hosted-control-120-'+start,campaignId,variant:'control',rate:1,seconds:120,
      http:stats,fixed,sha256:hash('x'),scored:false,workloadHash:hash(JSON.stringify(fixed)),
      meters:{archiveLists:9,archiveReads:4,archiveBytes:505,calls:216},offered:120,accepted:120,
      verified:pass?120:0,evidenceBytes:555,pass,exact:pass,backlogStable:pass,failures:[]}
    const pilot={scenario:'endurance-control',campaignId,started:new Date(start).toISOString(),...profile,
      dotdo:revision.dotdo,primitives:revision.primitives,stats,events:[
        event('preview ready',{name:worker,revision},2000),event('bounded window',bounded,155000),
        event('owner frontiers',{schema:1,pass,requests:210,frontierRequests:10},155001),
        event('verified teardown',{passed:pass},200000)]}
    const archived=captureEndurance(JSON.stringify(pilot),JSON.stringify(state))
    assert.equal(confirmEndurance(archived).result.http.requests,210)
    assert(!JSON.stringify(archived).includes(seed))
    archived.stats.requests-=10
    assert.throws(()=>confirmEndurance(archived),/HTTP counters/)
  }
})

test('status envelope matches the public owner client byte-for-byte with an offline transport',async()=>{
  const {samples}=fixture()
  const client=connect('https://test.invalid','synthetic',async (url,init)=>{
    assert.equal(new URL(String(url)).pathname,'/v1/status')
    assert.equal(Buffer.byteLength(String(init?.body)),requestBytes)
    return Response.json(samples[1].status)
  })
  assert.deepEqual(await client.owner(identity(scope),'writer-0').status(),samples[1].status)
})
