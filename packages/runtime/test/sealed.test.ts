import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {build} from 'esbuild'
import {Miniflare} from 'miniflare'
import {sealVersion,type Head,type Version} from 'digital-objects/durable-contract'
import {decode} from '../src/decode.ts'
import {Projection} from '../src/projection/index.ts'
import {expandSealed,sealedMeter,sendSealed,type SealedMeter,type SealedNotice} from '../src/sealed.ts'
import {dataset,link,next,scope,source} from './projection/fixtures.ts'
import {auditHistory,wireText} from './oracle/history.ts'

const worker = `
import {sendSealed,expandSealed,sealedMeter} from '../src/sealed.ts'
import {Projection} from '../src/projection/index.ts'
export default {
  async fetch(request:Request,env:{INDEX:R2Bucket}) {
    const {scope,heads,rows,fail} = await request.json()
    const meter=sealedMeter()
    const bucket=env.INDEX
    try {
      if (rows) {
        await sendSealed(bucket,{async send(batch) {
          if (fail==='before') throw Error('before_notice')
          await bucket.put('inbox/'+crypto.randomUUID(),JSON.stringify(batch)+'\\n')
          if (fail==='after') throw Error('lost_response')
        }},rows,meter)
        return Response.json({meter})
      }
      const files=await bucket.list({prefix:'inbox/'})
      const versions=[]
      for (const file of files.objects)
        versions.push(...await expandSealed(bucket,await (await bucket.get(file.key)).text(),meter))
      const pin=await new Projection(bucket).publish(scope,heads,versions,{compact:true})
      return Response.json({meter,pin,versions})
    } catch (e) { return Response.json({meter,error:e.message}) }
  }
}`
async function instance(dir?:string) {
  const bundle = await build({stdin:{contents:worker,resolveDir:import.meta.dirname,loader:'ts'},bundle:true,
    external:['cloudflare:*','node:*'],write:false,format:'esm',platform:'neutral',conditions:['browser'],mainFields:['module','main']})
  const mf=new Miniflare({script:bundle.outputFiles[0].text,modules:true,host:'127.0.0.1',port:0,cf:false,
    compatibilityDate:'2026-07-14',compatibilityFlags:['nodejs_compat'],r2Buckets:['INDEX'],r2Persist:dir})
  const call=async (body:{rows:Version[],fail?:'before'|'after'}|{heads:Head[]})=>{
    const res=await mf.dispatchFetch('http://local/',{method:'POST',body:JSON.stringify({scope,...body})})
    assert.equal(res.status,200)
    return await res.json() as {error?:string,meter:SealedMeter,versions:Version[]}
  }
  try { return {call,bucket:await mf.getR2Bucket('INDEX'),close:()=>mf.dispose()} }
  catch (e) { await mf.dispose();throw e }
}

const first=next(source('alpha'),{content:'€ Δ 😀\nline two',rels:[link(dataset)]})
const second=next(first,{event:'edit',content:'Δ',data:'{ "n":18446744073709551615 }'})
const third=next(second,{event:'delete',deleted:1,rels:[link(dataset,1)],data:''})
const beta=next(source('beta'),{rels:[link(dataset)]})
const hash=(value:string|Uint8Array)=>createHash('sha256').update(value).digest('hex')
const encode=(n:object)=>JSON.stringify(n,Object.keys(n).sort())
const wrap=(n:object)=>JSON.stringify({payload:encode(n)})+'\n'
const format=(rows:Version[])=>rows.map(wireText).join('\n')+'\n'
const key=(n:SealedNotice)=>'segments/'+n.sha+'.ndjson'

// Independent wire implementation from the authoritative journal, with no
// call to the runtime's route serializer, canonicalizer, or notice builder.
function expected(rows:Version[],bytes=Buffer.from(format(rows))):SealedNotice {
  const {tenant,env,ns,branch,variant,owner,gen,epoch,obj,prev,seq}=rows[0]
  const route=hash(JSON.stringify([JSON.stringify([tenant,env,ns,branch,variant]),owner,gen,epoch,obj]))
  const last=rows.at(-1)!
  return {schema:'segment/ndjson-v1',route,first:seq,last:last.seq,prev,digest:last.digest,
    count:rows.length,bytes:bytes.length,sha:hash(bytes)}
}

test('workerd publishes only after actual notices and intact R2 bytes survive duplicate sends and restart',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'sealed-'))
  let app=await instance(dir)
  t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true})})
  const rows=[first,second]
  const orphan=await app.call({rows,fail:'before'})
  assert.equal(orphan.error,'before_notice')
  assert.equal(orphan.meter.putAttempts,1)
  const n=expected(rows)
  const stored=await app.bucket.get(key(n))
  assert.ok(stored)
  assert.deepEqual(Buffer.from(await stored.arrayBuffer()),Buffer.from(format(rows)))
  assert.equal(orphan.meter.putBytes,n.bytes)
  assert.equal((await app.bucket.list({prefix:'inbox/'})).objects.length,0)
  assert.match((await app.call({heads:[second]})).error!,/missing source intervals/)
  await app.close()
  app=await instance(dir)
  const lost=await app.call({rows,fail:'after'})
  assert.equal(lost.error,'lost_response')
  assert.equal(lost.meter.reused,1)
  assert.equal(lost.meter.getBytes,n.bytes)
  const file=(await app.bucket.list({prefix:'inbox/'})).objects[0]
  const sink=await app.bucket.get(file.key)
  assert.deepEqual(JSON.parse(await sink!.text()),[{payload:encode(n)}])
  const retried=await app.call({rows})
  assert.equal(retried.error,undefined)
  assert.equal(retried.meter.reused,1)
  assert.equal(retried.meter.noticeBytes,Buffer.byteLength(wrap(n)))
  assert.equal((await app.bucket.list({prefix:'segments/'})).objects.length,1)
  assert.equal((await app.call({rows:[beta]})).error,undefined)
  const published=await app.call({heads:[second,beta]})
  assert.equal(published.error,undefined)
  assert.equal(published.meter.expandedNotices,3)
  assert.equal(published.meter.getBytes,n.bytes*2+expected([beta]).bytes)
  const reader=new Projection(app.bucket)
  const pin=await reader.pin(scope)
  const incoming={kind:'incoming' as const,target:dataset}
  assert.equal((await reader.query([scope],incoming)).rows.length,2)
  assert.match((await app.call({heads:[third,beta]})).error!,/missing source intervals/)
  assert.deepEqual(await reader.pin(scope),pin)
  // Repair may overlap earlier positions. Preserve every mutation and
  // authenticate overlap rather than dropping the entire repeated prefix.
  assert.equal((await app.call({rows:[second,third]})).error,undefined)
  const repaired=await app.call({heads:[third,beta]})
  assert.equal(repaired.error,undefined)
  const proof=auditHistory([third,beta],[first,second,third,beta]).openSinkAudit()
  for (const row of repaired.versions) proof.accept(row)
  assert.deepEqual(proof.finish(),{complete:true,unique:4,duplicates:3,missing:[]})
  assert.deepEqual((await reader.query([scope],incoming)).rows.map(r=>r.owner),['beta'])
  assert.equal((await reader.query([scope],incoming,{asOf:[pin.commit]})).rows.length,2)
  const lastGood=await reader.pin(scope)
  // Poison even one earlier occurrence. Later duplicate positions cannot
  // turn the altered private segment into a valid audit.
  await app.bucket.put(key(n),format(rows).replace('line two','line xxx'))
  assert.equal((await app.call({heads:[third,beta]})).error,'invalid_segment_checksum')
  assert.equal((await app.call({rows})).error,'invalid_segment_checksum')
  assert.deepEqual(await reader.pin(scope),lastGood)
  assert.equal((await app.bucket.get(key(n)))!.size,n.bytes)
  await app.bucket.delete(key(n))
  assert.match((await app.call({heads:[third,beta]})).error!,/missing sealed segment/)
  assert.deepEqual(await reader.pin(scope),lastGood)
})

test('rejects malformed wrappers, forged intervals, mixed modes, forked history and noncanonical segment bytes',async t=>{
  const app=await instance()
  t.after(()=>app.close())
  const {bucket}=app
  const stream={async send(batch:{payload:string}[]) {assert.ok(batch.length)}}
  const n=expected([first,second])
  await sendSealed(bucket,stream,[first,second])
  const file=wrap(n)
  assert.deepEqual(await expandSealed(bucket,file),[first,second])
  assert.deepEqual(await expandSealed(bucket,JSON.stringify([JSON.parse(file)])),[first,second])
  const full=JSON.stringify({payload:wireText(first)})+'\n'
  assert.throws(()=>decode(full+file,true),/unknown_sink_schema/)
  const duplicate='{"payload":"hidden","payload":'+JSON.stringify(encode(n))+'}'
  for (const malformed of [full,full+file,file+full,duplicate,'[]',file+'\n','{}',
    JSON.stringify({payload:encode(n),extra:1}),JSON.stringify({payload:encode(n)+' '}),
    wrap({...n,sha:'../inbox/secret'}),wrap({...n,first:'01'}),wrap({...n,count:0}),
    wrap({...n,count:1}),wrap({...n,bytes:0}),wrap({...n,codec:'unknown'})]) {
    const meter=sealedMeter()
    await assert.rejects(expandSealed(bucket,malformed,meter))
    assert.equal(meter.getAttempts,0)
  }
  for (const altered of [{route:hash('other')},{digest:hash('bad')},{prev:hash('wrong')},{first:'3',last:'4'}])
    await assert.rejects(expandSealed(bucket,wrap({...n,...altered})),/invalid_segment_interval/)
  await assert.rejects(expandSealed(bucket,wrap({...n,bytes:n.bytes+1})),/invalid_segment_size/)
  const fork=next(source('alpha'),{data:'{"fork":true}'})
  const forkNext=next(fork)
  await sendSealed(bucket,stream,[fork])
  await assert.rejects(expandSealed(bucket,file+wrap(expected([fork]))),/conflicting_replay/)
  for (const rows of [[],[first,first],[first,third],[first,forkNext],[first,beta],
    [first,next({...first,gen:2})],[first,next({...first,branch:'private'})],[{...first,digest:hash('bad')}]]) {
    const meter=sealedMeter()
    await assert.rejects(sendSealed(bucket,stream,rows,meter))
    assert.equal(meter.putAttempts,0)
  }
  const adversaries=[Buffer.from(format([first,forkNext])),Buffer.from(format([first,second])+'\n'),
    Buffer.from(format([first,second]).slice(0,-1)),Buffer.from(format([first,second]).replace('line two','line xxx')),
    Buffer.concat([Buffer.from([255]),Buffer.from(format([first,second]))])]
  for (const bytes of adversaries) {
    const forged=expected([first,second],bytes)
    await bucket.put(key(forged),new Uint8Array(bytes))
    await assert.rejects(expandSealed(bucket,wrap(forged)))
  }
  for (const used of [{getAttempts:512},{getBytes:16<<20},{expandedRows:32768}])
    await assert.rejects(expandSealed(bucket,file,{...sealedMeter(),...used}),/archive_budget/)
})

test('deterministic split, conditional create races and UInt64 positions',async t=>{
  const app=await instance()
  t.after(()=>app.close())
  const {bucket}=app
  const rows=[first]
  while(rows.length<4097) rows.push(next(rows.at(-1)!))
  const notices:string[][]=[]
  const stream={async send(batch:{payload:string}[]) {notices.push(batch.map(r=>r.payload))}}
  const a=sealedMeter(),b=sealedMeter()
  await Promise.all([sendSealed(bucket,stream,rows,a),sendSealed(bucket,stream,rows,b)])
  assert.equal(a.reused+b.reused,2)
  assert.deepEqual(notices[0],notices[1])
  assert.deepEqual(notices[0].map(s=>JSON.parse(s)),[expected(rows.slice(0,4096)),expected(rows.slice(4096))])
  assert.ok(a.noticeBytes*1000<a.putBytes)
  const {digest,h,schema,...fields}=second
  const tail=sealVersion({...fields,seq:'18446744073709551615'})
  await sendSealed(bucket,stream,[tail])
  assert.deepEqual(await expandSealed(bucket,wrap(expected([tail]))),[tail])
})

test('UTF-8 byte caps split oversized batches and preflight oversized rows before any upload',async()=>{
  const content='€'.repeat(1_400_000)
  const a=next(first,{content}), b=next(a,{content})
  const stored:string[]=[]
  const bucket={
    async put(path:string,body:string) {
      stored.push(path)
      return {size:Buffer.byteLength(body)}
    },
    async get() {return null},
  }
  const stream={async send(batch:{payload:string}[]) {assert.equal(batch.length,2)}}
  const meter=sealedMeter()
  await sendSealed(bucket,stream,[a,b],meter)
  assert.deepEqual(stored,[key(expected([a])),key(expected([b]))])
  assert.equal(meter.putBytes,Buffer.byteLength(format([a,b])))
  await assert.rejects(sendSealed(bucket,stream,[a,next(a,{content:content+content})]),/archive_budget/)
  assert.equal(stored.length,2)
})

test('encode matched source batches and report attempted bytes before any transport',async t=>{
  const rows=[first]
  while (rows.length<4096) rows.push(next(rows.at(-1)!))
  for (const count of [1,10,100,1000,4096]) {
    const batch=rows.slice(0,count)
    const meter=sealedMeter()
    const n=expected(batch)
    const bucket={
      async put(path:string,body:string) {
        assert.equal(path,key(n))
        assert.equal(body,format(batch))
        return {size:Buffer.byteLength(body)}
      },
      async get() {return null},
    }
    await sendSealed(bucket,{async send(sent){assert.deepEqual(sent,[{payload:encode(n)}])}},batch,meter)
    const full=batch.reduce((sum,row)=>sum+Buffer.byteLength(JSON.stringify({payload:wireText(row)}))+1,0)
    t.diagnostic(JSON.stringify({rows:count,full,notice:meter.noticeBytes,privateLog:meter.putBytes}))
  }
})
