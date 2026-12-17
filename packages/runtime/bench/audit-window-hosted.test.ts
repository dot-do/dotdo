import assert from 'node:assert/strict'
import {copyFile,cp,mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import test from 'node:test'
import {gzipSync,gunzipSync} from 'node:zlib'
import {canonical,sealVersion,ZERO,type Head,type Version} from 'digital-objects/durable-contract'
import {Miniflare} from 'miniflare'
import {connect} from '../src/client.ts'
import {Projection,type Stats} from '../src/projection/index.ts'
import {querySession} from '../src/projection/session.ts'
import {command,digest,evidence,keys,probes,workload} from './driver.ts'
import {auditWindow,hostedInventory} from './audit-window.ts'

test('only hour-long admissions cover 400 authenticated sink objects',()=>{
  for(const [seconds,cap] of [[120,125],[3600,400]]) {
    for(const count of [1,cap-1,cap]) assert(hostedInventory(seconds,count))
    for(const count of [NaN,0,-1,1.5,cap+1]) assert(!hostedInventory(seconds,count))
  }
  assert(!hostedInventory(3599,1))
})

// Deterministic hosted timeline with real Parquet, private compressed rolls,
// one failed drain, overlapping retransmission and a terminal late duplicate.
// No deployment, service credentials, external network or wall-clock waits.
async function fixture(dir:string,variant:'compact'|'control',every=false) {
  const start=1700000001000
  const id='hosted-'+variant+'-120-'+(start-2000)
  const campaignId='offline-private'
  const revision={dotdo:'a'.repeat(40),primitives:'b'.repeat(40),driver:digest('driver'),runner:every?digest('runner'):
      '26186dbc835ae7802465533a36a4470852fa89bec2f04f9a12b20e444108f455',
    sustained:digest('sustained'),bundle:digest('bundle')}
  if (every) Object.assign(revision,{cadence:'every-eligible-v1',frontiers:digest('frontiers'),
    checker:digest('checker'),wire:digest('wire'),cadenceSha256:digest(JSON.stringify(['every-eligible-v1',
      revision.runner,digest('frontiers'),revision.bundle,digest('wire'),digest('checker')]))})
  const scope={tenant:'synthetic',env:'preview',ns:'window.bench.example',branch:'main',variant:'control'}
  const owner='writer-0'
  const space={...scope,order:'strict' as const,owners:[owner]}
  const client=connect('http://localhost','unused',async()=>assert.fail('unexpected request'))
  const {maxCuts:_,...common}=workload({id,space,client,rate:1,seconds:120,archive:async()=>[],intervalMs:15000,format:'pipeline'})
  const fixed={...common,version:2,maxOffered:120,maxCalls:600,maxEvidenceBytes:512<<20,maxFileBytes:16<<20,
    recoveryHours:24,ramp:[1,2,5,10],ownersHash:digest(JSON.stringify(space.owners)),maxClockDriftMs:10,
    offerSeconds:120,reserveSeconds:0}
  const path=join(dir,'evidence.sqlite')
  await mkdir(join(dir,'inbox'))
  const db=new DatabaseSync(path)
  const mf=new Miniflare({host:'127.0.0.1',port:0,cf:false,modules:true,compatibilityDate:'2026-07-01',
    script:'export default {fetch(){return new Response(null)}}',r2Buckets:['CUTS','REPLAY']})
  try {
    db.exec(`CREATE TABLE arrivals (idx INTEGER PRIMARY KEY, due REAL, submitted REAL, sent REAL, received REAL,
      receipt TEXT, attempts INTEGER, error TEXT);
      CREATE TABLE journal (owner TEXT, seq INTEGER, digest TEXT, idx INTEGER, commitMs INTEGER,
        queryMs REAL, raw TEXT, seen REAL, PRIMARY KEY(owner,seq)) WITHOUT ROWID;
      CREATE TABLE objects (key TEXT PRIMARY KEY, hash TEXT, bytes INTEGER, seen REAL);
      CREATE TABLE events (at REAL, kind TEXT, value TEXT);`)
    const record=(at:number,kind:string,data:unknown)=>
      db.prepare('INSERT INTO events VALUES(?,?,?)').run(at,kind,JSON.stringify(data))
    const configuration={id,revision,campaignId,variant,rate:1,scope,fixed}
    record(start-1000,'configuration',configuration)
    const route={...scope,owner,obj:'d'.repeat(64),gen:1,epoch:1}
    const heads:Head[]=[{...route,seq:'0',digest:ZERO}]
    const rows:Version[]=[]
    const ids=keys(space,4)
    const clocks=[15,30,45,75,90,105,120,136]
    const compactArm=variant==='compact'
    // The t=45 managed poll sees only 15 rows behind a published journal
    // head of 30. Polls t=90 and t=120 replay the same prefix as the head.
    const frontier=compactArm?[15,30,30,75,75,105,105,120]:clocks.map(t=>Math.min(t,120))
    const rolls=[30,75,105,136]
    const lengths=[15,75,105,120]
    const times={commitToQuery:[] as number[],responseToQuery:[] as number[],dispatchToQuery:[] as number[],
      arrivalToQuery:[] as number[],commitToSink:[] as number[],pending:[] as number[]}
    for(let i=0;i<120;i++) {
      const cmd=command(i,ids)
      const {key,act,step,type,id,event}=cmd
      const due=start+i*1000,ts=due+10
      const row=sealVersion({...route,ts,prev:heads[i].digest,seq:String(i+1),actor:'writer',session:'window',
        act,step,type,id,event,source:'digital-objects',data:cmd.data??'',content:cmd.content??'',deleted:cmd.deleted??0,
        rels:cmd.rels??[fixed.repo,fixed.hot].map(ref=>({verb:'about',ref,deleted:1}))})
      rows.push(row)
      const position={...route,seq:row.seq,digest:row.digest}
      heads.push(position)
      const receipt={...position,act,step,key,inputHash:digest(canonical({...cmd,actor:'writer'})),result:{type,id}}
      db.prepare('INSERT INTO arrivals VALUES(?,?,?,?,?,?,?,NULL)').run(i,due,due,due,due+100,JSON.stringify(receipt),i%10?1:2)
      const query=start+clocks[frontier.findIndex(n=>n>i)]*1000+300
      const seen=start+rolls[lengths.findIndex(n=>n>i)]*1000+400
      db.prepare('INSERT INTO journal VALUES(?,?,?,?,?,?,?,?)').run(owner,i+1,row.digest,i,ts,query,canonical(row),seen)
      times.commitToQuery.push(query-ts)
      times.responseToQuery.push(query-due-100)
      times.dispatchToQuery.push(query-due)
      times.arrivalToQuery.push(query-due)
      times.commitToSink.push(seen-ts)
      times.pending.push(Math.max(query,seen)-ts)
    }
    let archiveBytes=0
    for(const [i,t] of [...rolls,137].entries()) {
      const group=rows.slice(lengths[i-1]??0,lengths[i])
      if(i===1 || t===137) group.push(rows[0])
      const envelopes=group.map(row=>({payload:canonical(row)}))
      const raw=i===2 ? JSON.stringify(envelopes) : envelopes.map(x=>JSON.stringify(x)).join('\n')+'\n'
      const bytes=gzipSync(raw)
      const key='inbox/part-'+i+'.json.gz'
      await writeFile(join(dir,key),bytes)
      db.prepare('INSERT INTO objects VALUES(?,?,?,?)').run(key,digest(bytes),bytes.length,start+t*1000+400)
      archiveBytes+=bytes.length*(t===137?1:2)
    }
    const timings=Object.fromEntries(Object.entries(times).map(([k,a])=>{
      a.sort((x,y)=>x-y)
      return [k,{n:120,p50:a[59],p95:a[113],p99:a[118],max:a[119]}]
    }))
    const meters={calls:0,sessions:0,sessionHits:0,attempts:132,retries:12,historyPages:compactArm?5:7,status:2,query:52,
      queryReads:0,queryBytes:0,metadataBytes:0,footerBytes:0,polls:11,compactions:2,repairAttempts:3,waits:1,
      missedTicks:0,archiveLists:10,archiveReads:9,archiveBytes,segmentReads:0,segmentReadBytes:0,duplicates:2,
      observerMs:2000,observerMisses:0,maxClockDriftMs:0,maxSchedulingLagMs:0,maxQueuedMs:0,maxInFlight:1,
      maxOutstanding:compactArm?46:31,maxPending:compactArm?16:1,maxReverseTail:0,lastReverseTail:0,peakRssBytes:10000000,maxClockSkewLowerBoundMs:0}
    function account(s:Stats) {
      meters.queryReads+=s.reads
      meters.queryBytes+=s.bytes
      meters.footerBytes+=s.footerBytes
      meters.metadataBytes+=s.metadataBytes
      meters.maxReverseTail=Math.max(meters.maxReverseTail,s.pendingFiles)
    }
    const bucket=await mf.getR2Bucket('CUTS')
    let now=start-500
    const index=new Projection(bucket,{buckets:compactArm?1:16,parallelReads:compactArm?4:1,
      overlap:compactArm,onProjection:m=>{if(m.complete) record(now,'projection',m)}})
    const queries=probes(ids[0])
    let target=await index.publish(scope,[heads[0]],[],{compact:false,reverse:true})
    account((await index.query([scope],queries[3],{asOf:[target.commit]})).stats)
    record(start,'offer',{start})
    let prev=0
    for(const [i,t] of clocks.entries()) {
      const began=start+t*1000
      const n=frontier[i]
      const repairing=t===75,final=t===136
      if(repairing) {
        await assert.rejects(index.publish(scope,[heads[60]],rows.slice(prev,60),
          {compact:true,reverse:true,failBeforeHead:true}),/injected/)
        account((await index.query([scope],queries[0])).stats)
        record(start+60500,'interruption',{began:start+60000,previous:target.commit,offered:61,accepted:60})
      }
      if(final) record(start+121100,'sink-lag',{began:start+121000,final:true})
      const compact=repairing || final || (i+1)%4===0,reverse=compact || (i+1)%3!==0
      now=began+100
      const managed=compactArm && [45,90,120].includes(t)
      const batch=managed?rows.slice(0,t===45?15:n):rows.slice(prev,n)
      target=await index.publish(scope,[heads[n]],batch,{compact,reverse})
      const cut={asOf:[target.commit]}
      const session=compactArm?await querySession(bucket,[space],queries,cut):null
      const answers=session?.answers??await Promise.all(queries.map(q=>index.query([scope],q,cut)))
      if(session) {meters.sessions++;meters.sessionHits+=session.stats.hits}
      const stats=answers.map(a=>a.stats)
      stats.forEach(account)
      meters.lastReverseTail=Math.max(...stats.map(s=>s.pendingFiles))
      record(began+500,'cut',{began,published:began+200,observed:began+300,target,proof:answers.map(a=>evidence(a.rows)),
        compact,reverse,repairing,final,delta:n-prev,pending:Math.min(t+1,120)-n,offered:Math.min(t+1,120),accepted:Math.min(t,120),audited:n,stats})
      prev=n
    }
    const writes={reads:0,bytes:0,putAttempts:0,putBytes:0}
    const fresh=new Projection(await mf.getR2Bucket('REPLAY'),{onProjection:m=>Object.assign(writes,m.coordinator)})
    const pin=await fresh.publish(scope,[heads[120]],rows,{compact:true,reverse:true})
    let bytes=0
    for(const q of queries) bytes+=(await fresh.query([scope],q,{asOf:[pin.commit]})).stats.bytes
    meters.calls=meters.attempts+meters.status+meters.historyPages+meters.polls+meters.query-5*meters.sessions+
      meters.archiveLists+meters.archiveReads
    const http={requests:meters.calls-meters.archiveLists-meters.archiveReads+2+3,mutations:133,bytes:180000,
      queryReads:meters.queryReads,queryBytes:meters.queryBytes,retries:3,mutationRetries:1,transportErrors:3,
      denials:2,applicationErrors:2,managedPolls:compactArm?(every?7:3):0}
    const report={id,campaignId,variant,revision,startedAt:new Date(start-1000).toISOString(),fixed,
      workloadHash:digest(JSON.stringify(fixed)),transport:'pipeline',rate:1,seconds:120,windowSeconds:120,
      planned:120,offered:120,accepted:120,committed:120,audited:120,sinkVerified:120,queryable:120,verified:120,
      exact:true,backlogStable:true,pass:true,capacityFailure:false,generatorLimited:false,observerLimited:false,
      clockUncertain:false,finalPending:0,p99Ms:timings.commitToQuery.p99,averages:[1,compactArm?8.5:1],stableTrend:true,
      oldestPendingMs:timings.pending.max,timings,meters,observedVerifiedPerSecond:120000/139000,
      warmupMs:1000,fillMs:15300,offerMs:120000,drainMs:16600,verificationMs:1400,activeMs:139000,elapsedMs:139000,
      cuts:8,interrupted:start+60100,recovered:start+75300,recoveredUnderLoad:true,
      replay:{count:120,publications:1,pin,bytes,writes},observerProcessCpuMicros:{user:1,system:1},eventLoopP99Ms:0,
      evidencePath:'evidence.sqlite',failures:[],scored:false}
    record(start+138000,'result',report)
    const data=await readFile(path)
    const result={...report,sha256:digest(data),evidenceBytes:data.byteLength,http,
      sql:{receipts:120,complete:true,owners:1,issues:[],pendingBefore:0,pendingAfter:0,
        usage:{attempts:132,failures:0,commits:120,replays:12,historyReads:60,historyRows:240}},environment:'offline'}
    await writeFile(join(dir,'result.json'),JSON.stringify(result))
    return result
  } finally {
    db.close()
    await mf.dispose()
  }
}

// Build prospective V3 evidence from the deterministic fixture above. The
// retained V2 evidence stays byte-for-byte unchanged. These traces exercise
// slow offset accumulation, a discontinuity, delayed delivery and RPC skew.
type Profile='gentle'|'span'|'step'|'threshold'|'skew'
async function timed(dir:string,scratch:string,profile:Profile,tamper='') {
  const path=join(scratch,'evidence.sqlite')
  await copyFile(join(dir,'evidence.sqlite'),path)
  const proof=JSON.parse(await readFile(join(dir,'result.json'),'utf8'))
  const wall=Date.parse(proof.startedAt)
  const start=wall+proof.warmupMs
  const warmup=start-250
  const utc=(at:number)=>{
    if(profile==='step' || profile==='threshold') return at+(at===warmup?(profile==='step'?11:10):0)
    if(profile==='skew') return at+Math.floor((at-wall)/7000)
    return at-Math.floor((at-wall)/(profile==='span'?4000:8000))
  }
  const db=new DatabaseSync(path)
  try {
    db.exec(`CREATE TABLE samples (mono REAL NOT NULL, utc INTEGER NOT NULL);
      ALTER TABLE arrivals ADD COLUMN sentUTC INTEGER;
      ALTER TABLE arrivals ADD COLUMN receivedUTC INTEGER;
      ALTER TABLE journal ADD COLUMN queryUTC INTEGER;
      ALTER TABLE journal ADD COLUMN seenUTC INTEGER;
      ALTER TABLE objects ADD COLUMN seenUTC INTEGER;`)
    const event=(name:string)=>JSON.parse(String(db.prepare('SELECT value FROM events WHERE kind=?').get(name)!.value))
    const result=event('result')
    const fixed={...result.fixed,version:3,clock:'utc-endpoints-v1'}
    result.fixed=fixed
    result.workloadHash=digest(JSON.stringify(fixed))
    db.prepare("UPDATE events SET value=? WHERE kind='configuration'").run(JSON.stringify({...event('configuration'),fixed}))
    const observations=[wall,warmup,start+60250,wall+result.activeMs-5]
    const samples=db.prepare('INSERT INTO samples VALUES(?,?)')
    const q:number[]=[],s:number[]=[],p:number[]=[]
    let skew=0,drift=0,epoch=0
    const input=db.prepare('UPDATE arrivals SET sentUTC=?,receivedUTC=? WHERE idx=?')
    const output=db.prepare('UPDATE journal SET queryUTC=?,seenUTC=? WHERE idx=?')
    for(const row of db.prepare('SELECT * FROM journal JOIN arrivals USING(idx)').all()) {
      const sent=Number(row.sent),end=Number(row.received),query=Number(row.queryMs),seen=Number(row.seen)
      const commit=Number(row.commitMs)
      observations.push(Number(row.submitted),sent,end)
      input.run(utc(sent),utc(end),row.idx)
      output.run(utc(query),utc(seen),row.idx)
      skew=Math.max(skew,utc(sent)-commit,commit-utc(end))
      for(const at of [end,query,seen]) drift=Math.max(drift,Math.abs((utc(at)-utc(sent))-(at-sent)))
      q.push(utc(query)-commit)
      s.push(utc(seen)-commit)
      p.push(Math.max(utc(query),utc(seen))-commit)
    }
    for(const row of db.prepare("SELECT rowid,value,at FROM events WHERE kind='cut'").all()) {
      const cut=JSON.parse(String(row.value))
      for(let i=0;i<(result.meters.sessions?1:6);i++) observations.push(cut.observed-i)
      observations.push(Number(row.at)-20)
      db.prepare('UPDATE events SET value=? WHERE rowid=?').run(
        JSON.stringify({...cut,observedUTC:utc(cut.observed)}),row.rowid)
    }
    for(const row of db.prepare('SELECT rowid,seen FROM objects').all()) {
      observations.push(Number(row.seen))
      if(Number(row.seen)<start+136500) observations.push(start+137000+Number(row.rowid))
      db.prepare('UPDATE objects SET seenUTC=? WHERE rowid=?').run(utc(Number(row.seen)),row.rowid)
    }
    let prior=wall
    for(const at of observations.sort((a,b)=>a-b)) {
      samples.run(at,utc(at))
      drift=Math.max(drift,Math.abs((utc(at)-utc(prior))-(at-prior)))
      epoch=Math.max(epoch,Math.abs(at-utc(at)))
      prior=at
    }
    const ranks=(a:number[])=>{
      a.sort((x,y)=>x-y)
      return {n:120,p50:a[59],p95:a[113],p99:a[118],max:a[119]}
    }
    Object.assign(result.timings,{commitToQuery:ranks(q),commitToSink:ranks(s),pending:ranks(p)})
    Object.assign(result.meters,{maxClockDriftMs:drift,maxEpochDriftMs:epoch,maxClockSkewLowerBoundMs:skew,
      clockSamples:observations.length})
    result.p99Ms=result.timings.commitToQuery.p99
    result.oldestPendingMs=result.timings.pending.max
    if(drift>10 || skew>5) {
      result.pass=false
      result.clockUncertain=true
      result.failures=[{stage:'clock',at:prior,message:'clock check'}]
    }
    db.prepare("UPDATE events SET value=? WHERE kind='result'").run(JSON.stringify(result))
    if(tamper) db.exec(tamper)
    Object.assign(proof,event('result'))
  } finally {db.close()}
  const data=await readFile(path)
  await writeFile(join(scratch,'result.json'),JSON.stringify({...proof,sha256:digest(data),evidenceBytes:data.length}))
  return auditWindow(scratch)
}

test('all eligible managed overrides are distinguished from legacy follow-up polls',async t=>{
  for(const arm of ['compact','control'] as const) {
    const dir=await mkdtemp(join(tmpdir(),'audit-every-'))
    t.after(()=>rm(dir,{recursive:true,force:true}))
    const sample=await fixture(dir,arm,true)
    const result=await auditWindow(dir)
    assert(result.status==='verified' && result.cadenceSha256,JSON.stringify(result))
    const http={...sample.http,managedPolls:arm==='control'?1:3}
    await writeFile(join(dir,'result.json'),JSON.stringify({...sample,http}))
    const rejected=await auditWindow(dir)
    assert(rejected.status==='invalid' && rejected.problem==='transport_counters',JSON.stringify(rejected))
  }
})

test('hosted control and compact reconcile raw rolls, transport retries, denials and pinned cuts',async t=>{
  for(const variant of ['compact','control'] as const) {
    const dir=await mkdtemp(join(tmpdir(),'audit-hosted-'))
    t.after(()=>rm(dir,{recursive:true,force:true}))
    const original=await fixture(dir,variant)
    const result=await auditWindow(dir)
    assert(result.status==='verified',JSON.stringify(result))
    assert.equal(result.sink.duplicates,2)
    assert.equal(result.sink.reads,9)
    assert.equal(result.proofs,48)
    assert.deepEqual(result.http,original.http)
    assert.equal(result.sessionCuts,variant==='compact'?8:0)
    assert(!/offline-private|writer-0|post-000|window\.bench|part-0/.test(JSON.stringify(result)))
    const scratch=await mkdtemp(join(tmpdir(),'audit-hosted-copy-'))
    t.after(()=>rm(scratch,{recursive:true,force:true}))
    const path=join(scratch,'evidence.sqlite'),first=join(scratch,'inbox/part-0.json.gz')
    await cp(join(dir,'inbox'),join(scratch,'inbox'),{recursive:true})
    async function copy(sql='',patch:Record<string,unknown>={},http=original.http) {
      await copyFile(join(dir,'evidence.sqlite'),path)
      await copyFile(join(dir,'inbox/part-0.json.gz'),first)
      const db=new DatabaseSync(path)
      try {
        if(sql==='rewrite') {
          const raw=gunzipSync(await readFile(first)).toString().replace('bench-000000','bench-000777')
          const bytes=gzipSync(raw)
          await writeFile(first,bytes)
          db.prepare('UPDATE objects SET hash=?,bytes=? WHERE rowid=1').run(digest(bytes),bytes.length)
        } else db.exec(sql)
        db.prepare("UPDATE events SET value=? WHERE kind='result'").run(JSON.stringify({
          ...JSON.parse(String(db.prepare("SELECT value FROM events WHERE kind='result'").get()!.value)),...patch}))
      } finally {db.close()}
      const data=await readFile(path)
      await writeFile(join(scratch,'result.json'),JSON.stringify({...original,...patch,http,
        sha256:digest(data),evidenceBytes:data.byteLength}))
      return auditWindow(scratch)
    }
    const invalid=(verdict:Awaited<ReturnType<typeof copy>>,code:string)=>{
      assert(verdict.status==='invalid',JSON.stringify(verdict))
      assert.equal(verdict.problem,code)
    }
    const gentle=await timed(dir,scratch,'gentle')
    assert(gentle.status==='verified' && gentle.clock==='utc-endpoints-v1',JSON.stringify(gentle))
    assert.equal(gentle.maxEpochDriftMs,17)
    assert.equal(gentle.clockSamples,variant==='control'?429:389)
    assert.equal(gentle.maxSpanDriftMs,7)
    assert.equal(gentle.timings.dispatchToQuery.p99,result.timings.dispatchToQuery.p99)
    assert(gentle.p99Ms!<result.p99Ms!)
    if(variant==='control') continue
    const threshold=await timed(dir,scratch,'threshold')
    assert(threshold.status==='verified' && threshold.maxClockDriftMs===10)
    for(const profile of ['step','span','skew'] as const) {
      const rejected=await timed(dir,scratch,profile)
      assert(rejected.status==='rejected' && 'replay' in rejected && rejected.exact && rejected.failures.includes('clock'),JSON.stringify(rejected))
      if(profile==='step') assert(rejected.maxAdjacentDriftMs===11 && rejected.maxSpanDriftMs===0)
      if(profile==='span') assert(rejected.maxAdjacentDriftMs!<=10 && rejected.maxSpanDriftMs!>10)
      if(profile==='skew') assert(rejected.maxClockDriftMs<=10 && rejected.maxClockSkewLowerBoundMs===7)
    }
    for(const [sql,problem] of [
      ['DELETE FROM samples WHERE rowid=3','clock_samples'],
      ['UPDATE samples SET mono=mono-1,utc=utc-1 WHERE rowid=3','clock_coverage'],
      ['UPDATE samples SET utc=utc+1 WHERE rowid=1','clock_anchor'],
      ['UPDATE samples SET mono=mono-10000 WHERE rowid=3','clock_sequence'],
      ['UPDATE samples SET utc=utc+12 WHERE rowid=2','clock_drift'],
      ['UPDATE samples SET utc=utc-100 WHERE rowid=(SELECT max(rowid) FROM samples)','clock_epoch'],
      ['UPDATE arrivals SET sentUTC=sentUTC+1 WHERE idx=2','clock_endpoint'],
      ['UPDATE arrivals SET receivedUTC=receivedUTC+1 WHERE idx=2','clock_endpoint'],
      ['UPDATE journal SET queryUTC=queryUTC+1 WHERE idx=2','first_visible_timestamp'],
      ['UPDATE journal SET seenUTC=seenUTC-1 WHERE idx=2','sink_utc'],
      ['UPDATE objects SET seenUTC=seenUTC-1 WHERE rowid=5','clock_endpoint'],
      ["UPDATE events SET value=json_set(value,'$.observedUTC',1) WHERE kind='cut' AND json_extract(value,'$.delta')=0",
        'clock_endpoint'],
      ["UPDATE events SET value=json_set(value,'$.meters.maxClockDriftMs',1) WHERE kind='result'",'clock_drift']
    ]) invalid(await timed(dir,scratch,'gentle',sql),problem)
    const legacy=await copy('',{pass:false,clockUncertain:true,
      meters:{...original.meters,maxClockDriftMs:15.95},failures:[{stage:'clock',at:0,message:'legacy drift'}]})
    assert(legacy.status==='rejected' && 'replay' in legacy && legacy.exact && legacy.failures.includes('clock') && !legacy.clock)
    for(const [sql,code] of [
      ["UPDATE objects SET hash=lower(hex(zeroblob(32))) WHERE rowid=1",'sink_hash'],
      ["UPDATE objects SET key='../evidence.sqlite' WHERE rowid=1",'sink_metadata'],
      ['DELETE FROM objects WHERE rowid=1','sink_inventory'],
      ['UPDATE objects SET seen=seen+1 WHERE rowid=1','sink_coverage'],
      ['rewrite','sink_position'],
      ["UPDATE journal SET raw=json_set(raw,'$.prev','bad') WHERE idx=55",'version_or_chain'],
      ["UPDATE events SET value=json_set(value,'$.proof[5]','bad') WHERE kind='cut'",'query_proof'],
      ["UPDATE events SET value=json_set(value,'$.scope.env','local') WHERE kind='configuration'",'configuration']
    ]) invalid(await copy(sql),code)
    const {http,meters,replay}=original
    for(const patch of [{transportErrors:2},{mutationRetries:0},{managedPolls:1},{queryReads:1}])
      invalid(await copy('',{},{...http,...patch}),'transport_counters')
    for(const patch of [{denials:1},{requests:http.requests+1},{applicationErrors:1}])
      invalid(await copy('',{},{...http,...patch}),'http_counters')
    invalid(await copy('',{},{...http,bytes:5<<20}),'hosted_budget')
    invalid(await copy('',{meters:{...meters,duplicates:1}}),'sink_counters')
    invalid(await copy('',{meters:{...meters,repairAttempts:1}}),'hosted_counters')
    invalid(await copy('',{replay:{...replay,writes:{...replay.writes,putBytes:1}}}),'replay_writes')
    invalid(await copy('',{replay:{...replay,bytes:1}}),'replay_reads')
    // The owner and registry counters are outside the SQLite result event.
    const sql=original.sql
    const telemetry=async(snapshot:unknown)=>{
      await writeFile(join(dir,'result.json'),JSON.stringify({...original,sql:snapshot}))
      return auditWindow(dir)
    }
    invalid(await telemetry({...sql,usage:{...sql.usage,replays:0}}),'owner_counters')
    const restarted=await telemetry({...sql,usage:null,complete:false,issues:['owner_restarted']})
    assert(restarted.status==='verified' && !restarted.sqlComplete)
    const failed=await copy('',{exact:false,pass:false,verified:0,
      failures:[{stage:'sink recheck',message:'private fault',at:0}]})
    assert(failed.status==='rejected' && failed.partial && !failed.exact && !failed.verified)
    assert.deepEqual(failed.failures,['sink recheck'])
    assert(!JSON.stringify(failed).includes('private fault'))
  }
})
