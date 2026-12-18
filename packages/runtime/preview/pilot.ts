import {gunzipSync} from 'node:zlib'
import {randomBytes} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import {readFile,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {DB} from 'ai-database'
import {createDurableProvider} from 'ai-database/durable'
import {sha256, type Version} from 'digital-objects/durable-contract'
import {connect} from '../src/client.ts'
import {exportRecovery,verifyRecovery} from '../src/recovery.ts'
import {identity,writer,type Space} from '../src/definition.ts'
import {openFileAudit} from '../test/oracle/archive.ts'
import {auditHistory} from '../test/oracle/history.ts'
import {verifyShadow} from '../test/oracle/shadow.ts'
import {branchSpaces,rehearseBranches} from './branches.ts'
import {rehearseRollback} from './rollback.ts'
import {summarizeTrial} from '../src/telemetry-model.ts'
import {runTrial} from '../bench/driver.ts'
import type {Answer,ProjectionMeter} from '../src/projection/model.ts'
import {transient} from './limits.ts'
import {withPreview,type Preview} from './cloud.ts'
import type {Query} from '../src/projection/model.ts'

import {confirmManaged} from './managed.ts'
import {compactServing} from './compact.ts'
const requested=process.argv[3]??'acceptance'
const partitioned=requested==='acceptance-compact' || requested==='branches-compact'
const choice=partitioned?requested.slice(0,-'-compact'.length):requested
assert(process.argv[2]==='--semantics' && process.argv.length<=4 &&
  ['acceptance','branches','control','checkpoint','direct','sealed','series','journal','compact','compare'].includes(choice))
const variants=choice==='compare'?['control','journal','compact']:choice==='series'?['control','direct','sealed']:[choice]
const campaign=Date.now()
for (const scenario of variants) await pilot(scenario)

async function pilot(scenario:string) {
const branches=scenario==='branches'
const screen=['control','checkpoint','direct','sealed','journal','compact'].includes(scenario)
const at=()=>new Date().toISOString()
const git=(path:string)=>execFileSync('git',['-C',path,'rev-parse','HEAD'],{cwd:import.meta.dirname,encoding:'utf8'}).trim()
const live:Space={tenant:'synthetic',env:'preview',ns:'prints.invalid/catalog',branch:'main',variant:'control',
  owners:['east','west'],order:'vector'}
const hidden:Space={...live,tenant:'unauthorized'}
const sample:Space={...live,ns:'research.invalid/items'}
const reviews=branchSpaces()
const benchmark:Space={...live,ns:'bench.invalid/durable',owners:['writer-0'],order:'strict'}
const spaces=branches?reviews:screen?[benchmark]:[live,sample,hidden]
const grants=branches?[reviews[0]]:screen?[benchmark]:[live,sample]
const primary=randomBytes(32).toString('hex'),admin=randomBytes(32).toString('hex')
const viewer=scenario==='acceptance'?randomBytes(32).toString('hex'):undefined
const expires=Date.now()+15*60*1000
const definition={spaces,expires,...(partitioned && compactServing),...(screen && {projectors:1 as const}),
  ...(['journal','compact'].includes(scenario) && {transport:'journal' as const}),
  ...(scenario==='compact' && {overlap:true,shards:1 as const,parallelReads:4 as const}),
  ...(scenario==='direct' && {transport:'direct' as const}),
  ...(scenario==='sealed' && {transport:'sealed' as const}),
  ...(scenario==='checkpoint' && {intake:'checkpoint' as const}),principals:[
  {actor:'clerk',session:'pilot',hash:sha256(primary),scopes:grants,write:!branches,operate:!branches},
  {actor:'fixture',session:'pilot',hash:sha256(admin),scopes:spaces,write:true,operate:true},
  ...(viewer?[{actor:'viewer',session:'pilot',hash:sha256(viewer),scopes:[live],write:false,operate:false}]:[])]}
const dataset='https://schema.org.ai/Dataset',repo='https://github.com/vercel/next.js'
const incoming:Query={kind:'incoming',target:dataset}
const earliest=Date.now()
const limits={clientRequests:300,queryReads:20000,attemptedMutations:50,requestBytes:10*1024*1024,seconds:900,
  marginalEstimateCeilingUSD:1}
// Conservative pilot envelope at marginal list rates. Limits cover the small fixed
// fixture, including stopped-consumer retries, replay, warmup and teardown.
const estimatedUSD = (500*.30 + 500*10000*.02 + 25000*.15 + ((branches?8:7)+(partitioned?spaces.length:0))*limits.seconds*.128*12.50 +
  50000*1 + 500000*.001 + 30000*4.50 + 180000*.36 + 3000*.40)/1e6 +
  .02*(.04+.03) + .1*(.20+.0185)
assert(estimatedUSD<limits.marginalEstimateCeilingUSD,'pilot estimate exceeds ceiling')
const stats={retries:0,requests:0,mutations:0,bytes:0,queryReads:0,queryBytes:0}
const events:{time:string,stage:string,details:unknown}[]=[]
const report={scenario,campaign,...(partitioned && {serving:compactServing}),...(viewer && {rollbackSchema:1,managedSchema:1}),started:at(),dotdo:git('../../..'),primitives:git('../../../primitives'),limits,estimatedUSD,stats,events}
let output=join(tmpdir(),'dotdo-pilot-'+earliest+'.json')
let receipt=''
async function record(stage:string,details:unknown={}) {
  events.push({time:at(),stage,details})
  console.log(at(),stage)
  await writeFile(output,JSON.stringify(report,null,2)+'\n',{mode:0o600})
}
const attempt:typeof fetch=async (url,init)=>{
  stats.requests++
  if(String(url).endsWith('/mutate'))stats.mutations++
  stats.bytes+=Buffer.byteLength(String(init?.body??''))
  assert(Date.now()<expires && stats.requests<=limits.clientRequests && stats.mutations<=limits.attemptedMutations &&
    stats.bytes<=limits.requestBytes,'pilot budget')
  const res=await fetch(url,init)
  if (res.ok && /\/query(-session)?$/.test(String(url))) {
    const a=await res.clone().json() as Pick<Answer,'stats'>
    stats.queryReads+=a.stats.reads
    stats.queryBytes+=a.stats.bytes
    assert(Number.isSafeInteger(stats.queryReads) && stats.queryReads<=limits.queryReads,'pilot read budget')
  }
  return res
}
const send:typeof fetch=async (url,init)=>{
  for (let i=0;;i++) {
    const res=await attempt(url,init)
    // A new workers.dev hostname can be missing in one colo after another answers.
    // Retry the identical serialized body. Never retry an application rejection.
    const html=res.headers.get('content-type')?.startsWith('text/html')
    if (i===4 || !await transient(res)) {
      if (html && !res.ok) events.push({time:at(),stage:'upstream HTTP failure',
        details:{op:new URL(String(url)).pathname,status:res.status,attempt:i+1}})
      return res
    }
    events.push({time:at(),stage:'transport retry',details:{op:new URL(String(url)).pathname,status:res.status,attempt:i+1}})
    await res.body?.cancel()
    stats.retries++
    await delay(1000*(i+1))
  }
}
async function waitFor<T>(fn:()=>Promise<T|false>, attempts=32):Promise<T>{
  for(let i=0;i<attempts;i++){
    const value=await fn()
    if(value!==false)return value
    await delay(3000)
  }
  throw Error('pilot visibility deadline')
}
async function run(ctx:Preview) {
  receipt=ctx.receipt
  const app=connect(ctx.url,primary,send)
  const fixture=connect(ctx.url,admin,send)
  const route=(type:string,id:string)=>writer(live,type,id)
  const provider=createDurableProvider({client:app,scope:live,route})
  const {db}=DB({Edition:{remaining:'number',next:'number'}},{provider})
  const id='last-ferry'
  const owner=app.owner(live,route('Edition',id))
  const order={order:'order:web-8',act:'web-8',key:'web-8',step:1}
  await record('preview ready',{name:ctx.name})
  await delay(viewer||partitioned?60000:15000)
  if (branches) {
    await rehearseBranches(fixture,reviews,record,{reader:app,inbox:ctx})
    return
  }
  if (screen) {
    const snapshot=async()=>fixture.telemetry(benchmark,benchmark.owners[0])
    const first=await snapshot()
    const publications:ProjectionMeter[]=[]
    const result=await runTrial({id:scenario+'-'+earliest,space:benchmark,client:app,rate:2,seconds:10,
      format:'pipeline',readSession:scenario==='compact',intervalMs:2000,projectors:1,maxOffered:20,
      ...(scenario==='sealed' && {readSegment:ctx.readSegment}),
      archive:async()=>Promise.all((await ctx.list()).map(async file=>({key:file.key,bytes:await ctx.read(file.key)}))),
      sync:async (options,phase)=>{
        const {pin,meter}=phase==='poll' ? await fixture.advance(benchmark,{...options,repair:false}) :
          await fixture.measureSync(benchmark,{...options,repair:false})
        publications.push(meter)
        assert(meter.complete && meter.dispatches===meter.partitions.length)
        return pin
      }})
    const last=await snapshot()
    await record('bounded screen',{first,last,sql:summarizeTrial([first],[last]),publications,result})
    assert(result.exact && result.verified===20,'incomplete hosted screen')
    assert(publications.some(m=>m.dispatches===1 && m.source.accepted>0),'no partition worker measured')
    return
  }
  for(let n=0;n<5;n++) {
    try {
      assert.equal((await owner.status()).committed.seq,'0')
      break
    } catch(e) {
      if (n===4) throw e
      await record('owner not ready',String(e).slice(0,200))
      await delay(2500)
    }
  }
  await db.Edition.create(id,{remaining:1,next:40})
  const drop=connect(ctx.url,primary,async (...args)=>{
    const r=await send(...args)
    if (!r.ok) throw Error(await r.text())
    await r.arrayBuffer()
    throw Error('lost_response')
  })
  await assert.rejects(createDurableProvider({client:drop,scope:live,route}).reserve('Edition',id,order),/lost_response/)
  const restarted=await send(new URL('/v1/test-restart',ctx.url),{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(30000),
    headers:{authorization:'Bearer '+admin,'content-type':'application/json'},
    body:JSON.stringify({scope:live,owner:route('Edition',id)})})
  if (!restarted.ok) throw Error((await restarted.text()).slice(0,120))
  const restartProof=await restarted.json() as {previous:string,current:string,committed:{digest:string},receipts:number}
  assert.notEqual(restartProof.previous,restartProof.current)
  assert.equal(restartProof.receipts,2)
  await record('owner restarted after discarded response',restartProof)
  const recoveredFile=join(tmpdir(),'dotdo-owner-'+earliest+'.ndjson')
  const recovered=await exportRecovery(ctx.url,admin,(await owner.status()).committed,recoveredFile,{send,limit:1})
  assert.equal(recovered.pages,2)
  assert.equal(recovered.pin.digest,restartProof.committed.digest)
  const recoveredSale=await verifyRecovery(recoveredFile,recovered,{actor:'clerk',type:'Edition',id,
    act:order.act,key:order.key,step:order.step,event:'reserve',reserve:{order:order.order}})
  assert.deepEqual(recoveredSale?.result,{order:order.order,print:40})
  await record('operator receipt and history exported before retry',recovered)
  const [retry,other]=await Promise.allSettled([provider.reserve('Edition',id,order),
    provider.reserve('Edition',id,{...order,key:'door',act:'door',order:'order:door-40'})])
  if (retry.status==='rejected') throw retry.reason
  assert.equal(other.status,'rejected')
  assert.match(String(other.reason),/sold_out/)
  const sale=retry.value
  assert.deepEqual(recoveredSale,sale)
  assert.equal(sale.digest,restartProof.committed.digest)
  assert.deepEqual(sale.result,{order:order.order,print:40})
  await assert.rejects(provider.reserve('Edition',id,{...order,order:'altered'}),/idempotency_conflict/)
  await assert.rejects(owner.mutate({type:'Edition',id,event:'update',act:'rewind',key:'rewind',step:0,
    data:'{"remaining":1,"next":40}'}),/reservation_conflict/)
  await assert.rejects(owner.mutate({type:'Edition',id,event:'test-abort',act:'rollback',key:'rollback',step:0,
    data:'{"remaining":9,"next":41}',rels:[{verb:'fault',ref:dataset,deleted:0}]}),/injected_rollback/)
  const history=await owner.history()
  assert.equal(history.length,2)
  assert.equal(history[1].digest,sale.digest)
  await record('lost response and rollback verified',{sale,history,serverCommitRowMs:history[1].ts})
  const refs=[dataset,repo].map(ref=>({verb:'about',ref,deleted:0 as const}))
  const post=(space:Space,key:string)=>fixture.owner(space,writer(space,'Post',key))
  let second='1'
  while (route('Post','0')===route('Post',second))second=String(Number(second)+1)
  for(const [space,key] of [[live,'0'],[live,second],[sample,'0'],[hidden,'0']] as const){
    await post(space,key).status()
    await post(space,key).mutate({type:'Post',id:key,act:'post'+key,key:'post'+key,step:0,event:'create',
      expected:'0',data:key==='0'?'{"price":1}':'{"price":"1"}',rels:refs})
  }
  await assert.rejects(app.query([live,hidden],incoming),/forbidden/)
  await record('two writers and tenant denial verified')
  const model=async()=>{
    const owners=spaces.flatMap(s=>s.owners.map(o=>fixture.owner(s,o)))
    const heads=[]
    const history:Version[]=[]
    for(const owner of owners) {
      heads.push((await owner.status()).committed)
      history.push(...await owner.history())
    }
    return {truth:auditHistory(heads,history),history}
  }
  const files=async (truth:ReturnType<typeof auditHistory>)=>{
    const audit=openFileAudit(truth,'pipeline')
    for (const f of await ctx.list()) audit.accept(f.key,await ctx.read(f.key))
    return audit.finish()
  }
  // On a pending roll, only reread payloads after a change to the listing.
  // Prior observed files may neither disappear nor change while waiting.
  const rawReader=(truth:ReturnType<typeof auditHistory>)=>{
    const seen=new Map<string,string>()
    let prior:Awaited<ReturnType<typeof files>>|undefined
    return async()=>{
      const list=await ctx.list()
      const entries=new Map(list.map(f=>[f.key,JSON.stringify([f.etag,f.size,f.last_modified])]))
      assert.equal(entries.size,list.length)
      for(const [key,stamp] of seen)assert.equal(entries.get(key),stamp,'managed file changed')
      if(prior && entries.size===seen.size)return prior
      const audit=openFileAudit(truth,'pipeline')
      for(const f of list) audit.accept(f.key,await ctx.read(f.key))
      for(const [key,stamp] of entries)seen.set(key,stamp)
      return prior=audit.finish()
    }
  }
  const initial=await model()
  const raw=await waitFor(async()=>{
    const result=await files(initial.truth)
    return result.complete && result
  })
  await record('actual sink complete with consumer stopped',raw)
  await assert.rejects(app.query([live],incoming,{atLeast:[sale]}),/unavailable/)
  const bad=await ctx.inject(JSON.stringify({payload:'{"schema":999}'})+'\n')
  try {await assert.rejects(app.sync(live,{repair:false}),/unknown_sink_schema/)}
  finally {await ctx.removeFault(bad)}
  await assert.rejects(app.sync(live,{failBeforeHead:true,repair:false}),/injected_publication_failure/)
  await assert.rejects(app.query([live],incoming,{atLeast:[sale]}),/unavailable/)
  await record('schema mismatch and prepublication interruption rejected')
  await ctx.start()
  const visible=async (scope:Space,query:Query,required:typeof sale)=>{
    try {return await app.query([scope],query,{atLeast:[required]})}
    catch(e){if(String(e).includes('unavailable')) return false;throw e}
  }
  const first=await waitFor(()=>visible(live,incoming,sale))
  assert.equal(first.rows.length,2)
  assert.equal((await provider.snapshot({atLeast:[sale]}).list('Edition',{where:{remaining:0}})).length,1)
  const baseline=await confirmManaged(initial.truth,live,rawReader(initial.truth),fixture,undefined,undefined,{pin:first.pins[0]})
  await record('initial managed cut confirmed',baseline)
  const old=first.pins[0].commit
  assert.equal((await fixture.query([live],incoming)).pins[0].commit,old)
  await record('two readers and DB snapshot at audited cut',first)
  await ctx.stop()
  const tail=await post(live,'0').mutate({type:'Post',id:'0',event:'unlink',act:'unlink',key:'unlink',step:0,
    rels:[{...refs[0],deleted:1}]})
  const after=await model()
  const full=await waitFor(async()=>{const result=await files(after.truth);return result.complete && result})
  const copies=[]
  for (const f of full.files) {
    const bytes=await ctx.read(f.key)
    const text=(bytes[0]===31 ? gunzipSync(bytes,{maxOutputLength:8<<20}) : bytes).toString()
    if (text.includes(tail.digest)) copies.push(f)
  }
  assert.equal(copies.length,1,'need a single independently verified tail file for quarantine')
  const newFile=copies[0]
  const restore=await ctx.quarantine(newFile.key)
  try {
    const incomplete=await files(after.truth)
    const expected=after.truth.heads.find(h=>h.obj===tail.obj && h.digest===tail.digest)!
    assert(expected && expected.seq===tail.seq)
    assert(!incomplete.complete && incomplete.unique===full.unique-1)
    assert.deepEqual(incomplete.missing,[{head:expected,from:tail.seq,to:tail.seq}])
    await assert.rejects(app.sync(live,{repair:false}),/missing sink intervals/)
    const prior=baseline.pin.heads.find(h=>h.owner===tail.owner)!
    assert.deepEqual(expected,{...prior,seq:String(BigInt(prior.seq)+1n),digest:tail.digest})
    const gap=await fixture.owner(live,tail.owner).status()
    assert.deepEqual(gap.committed,expected)
    assert.deepEqual(gap.delivered,expected)
    assert.deepEqual(gap.audited,prior)
    assert.deepEqual(gap.published,prior)
    assert.equal(gap.pending,1)
    await record('absent final interval detected without a later write',{...incomplete,gap,absent:newFile.key})
    await ctx.start()
    await assert.rejects(app.sync(live),/missing sink intervals/)
    const fixed=await waitFor(()=>visible(live,incoming,tail),44)
    assert.equal(fixed.rows.length,1)
    const recovery=await confirmManaged(after.truth,live,rawReader(after.truth),fixture,newFile.key,undefined,
      {pin:fixed.pins[0],digest:tail.digest})
    assert(recovery.proof.files.some(f=>!incomplete.files.some(old=>old.key===f.key)))
    await record('managed copy confirmed while original withheld',recovery)
    await record('history replay reached sink and published',fixed)
  } finally {await restore()}
  assert(viewer)
  await rehearseRollback({operator:fixture,reader:connect(ctx.url,viewer,send),
    live,sample,hidden,old:first.pins[0],prior:initial.truth,tail,target:dataset,second,record,
    waitForPoint:deletion=>waitFor(()=>visible(live,{kind:'point',type:'Post',id:second,includeDeleted:true},deletion)),
    async auditedCurrent(deletion,pin){
      assert.equal((await provider.get('Edition',id))?.remaining,0)
      const {truth,history}=await model()
      const deletionProof=await confirmManaged(truth,live,rawReader(truth),fixture,undefined,undefined,
        {pin,digest:deletion.digest})
      assert(deletionProof.pin.heads.some(h=>h.owner===deletion.owner && h.digest===deletion.digest))
      const {proof}=deletionProof
      await record('managed deletion confirmed before clearing rollback',deletionProof)
      await record('owner balance and sink checked with rollback active',{remaining:0,unique:proof.unique,
        duplicates:proof.duplicates,filesSHA256:sha256(JSON.stringify(proof.files)),historySHA256:sha256(JSON.stringify(history))})
      return truth
    }})
  await ctx.stop()
  const pins=await Promise.all(grants.map(s=>app.sync(s,{compact:true,reverse:false,repair:false})))
  const final=await model()
  const proof=await files(final.truth)
  assert(proof.complete && proof.duplicates>0)
  const shadow=await verifyShadow(final.truth,grants.map(identity),q=>app.query(grants,q,{asOf:pins.map(p=>p.commit)}),
    [incoming,{kind:'incoming',target:repo},{kind:'incoming',target:'github.com',match:'domain'},
      {kind:'incoming',target:'github.com/vercel',match:'base'},{kind:'incoming',target:'github.com/ver',match:'base'},
      {kind:'outgoing',id:'0'},{kind:'point',id:'0'},{kind:'where',where:{price:1}},{kind:'where',where:{price:'1'}}])
  await record('independent sink and shadow parity',{proof,shadow,pins,history:final.history})
}
console.log('Evidence',output)
await record('started',limits)
try {
  await withPreview(definition,async ctx=>{
    try { await run(ctx) }
    catch (e) {
      const text=e instanceof Error?e.message:String(e)
      const known=/^(pilot [a-z ]+|controller [a-z ]+|controller HTTP \d+|preview: [a-zA-Z0-9_ -]{1,80})$/.test(text)
      await record('workload failure',{reason:known?text:'unclassified',digest:sha256(text),previous:events.at(-1)?.stage})
      throw e
    }
  })
  const {cleanup,counts,requests,verified}=JSON.parse(await readFile(receipt,'utf8'))
  assert(verified && Object.values(cleanup).every(Boolean))
  await record('verified teardown',{cleanup,counts,requests,verified})
} catch(error) {
  const message = error instanceof Error ? error.message : 'preview failed'
  await record('rejected',{message:message.slice(0,180)})
  throw error
}
}
