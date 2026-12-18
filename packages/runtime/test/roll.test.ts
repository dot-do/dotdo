import assert from 'node:assert/strict'
import {readFile,readdir} from 'node:fs/promises'
import {join} from 'node:path'
import test from 'node:test'
import {gzipSync,gunzipSync} from 'node:zlib'
import {build} from 'esbuild'
import {Miniflare} from 'miniflare'
import {readRoll} from '../src/roll.ts'

test('all bytes must belong to gzip members even on runtimes that accept zero padding',async()=>{
  const part=gzipSync('first'),last=gzipSync('last')
  const decode=(data:Buffer)=>readRoll(new Response(new Uint8Array(data)).body!,true,16,data.length)
  assert.deepEqual(await decode(Buffer.concat([part,last])),{text:'firstlast',bytes:9})
  for (const suffix of [Buffer.alloc(1),Buffer.alloc(20),Buffer.concat([Buffer.alloc(1),last])]) {
    await assert.rejects(decode(Buffer.concat([part,suffix])))
  }
})

test('workerd reads the complete concatenated Pipelines roll and rejects a bad second member',async t=>{
  const {outputFiles}=await build({entryPoints:[join(import.meta.dirname,'roll-fixture.ts')],bundle:true,
    platform:'neutral',external:['node:*'],write:false,format:'esm'})
  const mf=new Miniflare({script:outputFiles[0].text,modules:true,host:'127.0.0.1',port:0,cf:false,
    compatibilityDate:'2026-07-14',compatibilityFlags:['nodejs_compat']})
  t.after(()=>mf.dispose())
  async function run(body:Buffer,max:number,gzip=true,ok=true,stored=body.byteLength) {
    const r=await mf.dispatchFetch('https://roll.local/?gzip='+Number(gzip)+'&max='+max+'&stored='+stored,
      {method:'POST',body:new Uint8Array(body)})
    const text=await r.text()
    if (!ok) { assert.equal(r.status,422); return }
    assert.equal(r.status,200,r.status===422?text:'unexpected response')
    const expected=gzip?gunzipSync(body):body
    assert.equal(Number(r.headers.get('x-size')),expected.byteLength)
    assert(expected.equals(Buffer.from(text)))
  }
  const a=Buffer.from('{"payload":"first"}\n'),b=Buffer.from('{"payload":"second 🌱"}\n')
  const first=gzipSync(a),last=gzipSync(b),both=Buffer.concat([first,last])
  await run(both,a.length+b.length)
  await run(first,a.length)
  await run(both,1000,true,false,both.length-1)
  await run(both,1000,true,false,both.length+1)
  // Exercise a buffer rollover and valid empty member. Never infer member
  // boundaries from the last byte or a decoded output length.
  const data=Buffer.alloc(65536,65)
  await run(Buffer.concat([gzipSync(data,{level:0}),gzipSync(''),last]),data.length+b.length)
  await run(b,b.length,false)
  await run(both,a.length+b.length-1,true,false)
  await run(b,b.length-1,false,false)
  await run(Buffer.concat([first,gzipSync('x'.repeat(512*1024))]),4096,true,false)
  await run(both.subarray(0,-1),1000,true,false)
  await run(Buffer.concat([both,Buffer.from('unframed')]),1000,true,false)
  await run(Buffer.concat([both,Buffer.alloc(1)]),1000,true,false)
  await run(Buffer.concat([first,Buffer.alloc(1),last]),1000,true,false)
  await run(Buffer.concat([first,Buffer.alloc(20),Buffer.from('unframed')]),1000,true,false)
  const corrupt=Buffer.from(both)
  corrupt[corrupt.length-8]^=1
  await run(corrupt,1000,true,false)
  await run(Buffer.concat([first,gzipSync(Buffer.from([255]))]),1000,true,false)
  const split=b.indexOf(0xf0)+2
  await run(Buffer.concat([gzipSync(b.subarray(0,split)),gzipSync(b.subarray(split))]),b.length)
  const inbox=process.env.DOTDO_ROLL_FIXTURES
  if (inbox) for (const key of await readdir(inbox)) {
    assert(/^[-0-9a-z]+\.json\.gz$/i.test(key))
    await run(await readFile(join(inbox,key)),16<<20)
  }
})
