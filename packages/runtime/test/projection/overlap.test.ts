import assert from 'node:assert/strict'
import {test} from 'node:test'
import {join} from 'node:path'
import {build} from 'esbuild'
import {Miniflare} from 'miniflare'
import {dataset,repo} from './fixtures.ts'
import type {Result} from './overlap-worker.ts'

async function fixture() {
  const code=await build({entryPoints:[join(import.meta.dirname,'overlap-worker.ts')],bundle:true,
    external:['cloudflare:*','node:*'],write:false,format:'esm',platform:'neutral',conditions:['browser'],
    mainFields:['module','main']})
  const mf=new Miniflare({script:code.outputFiles[0].text,modules:true,host:'127.0.0.1',port:0,cf:false,
    compatibilityDate:'2026-07-14',compatibilityFlags:['nodejs_compat']})
  return {close:()=>mf.dispose(),run:async(overlap:boolean,ms=0,fault='')=>{
    const res=await mf.dispatchFetch('http://local/',{method:'POST',body:JSON.stringify({overlap,ms,fault})})
    if (!res.ok) throw Error(await res.text())
    return res.json() as Promise<Result>
  }}
}

function inspect({screens,history}:Result) {
  assert.equal(screens.length,5)
  const expected=[[repo,dataset],[repo],[dataset],[],[repo]]
  for (const [i,cut] of screens.entries()) {
    const {meter,waves,point,incoming,outgoing,typed,tombstones,pin}=cut
    assert.equal(meter.complete,true)
    assert.equal(meter.headCommitted,true)
    assert.equal(meter.dispatches,1)
    assert.equal(meter.partitions.length,1)
    const physical=waves.flat()
    const io=[meter.coordinator,...meter.partitions]
    assert.equal(io.reduce((n,m)=>n+m.putAttempts,0),physical.filter(x=>x.startsWith('put:')).length)
    assert.equal(io.reduce((n,m)=>n+m.reads,0),physical.filter(x=>!x.startsWith('put:')).length)
    const wave=(op:string)=>waves.findIndex(row=>row.includes(op))
    for (const required of ['head:docs','head:rels','put:audit',...(i?['put:commits']:[])])
      assert(wave(required)>=0 && wave(required)<wave('put:heads'),required)
    if (i===1) assert.equal(wave('put:reverseHead'),-1)
    else assert(wave('put:reverseHead')>wave('put:heads'))
    assert.equal(incoming.stats.pendingFiles>0,i===1)
    assert.deepEqual(incoming.rows,outgoing.rows)
    assert.deepEqual(incoming.rows.map(r=>'ref' in r&&r.ref).sort(),expected[i])
    assert.deepEqual(incoming.rows,history[i].rows)
    for (const answer of [point,incoming,outgoing,typed,tombstones,history[i]]) assert.deepEqual(answer.pins,[pin])
    assert.equal(typed.rows.length,i===1?1:0)
    assert.equal(point.rows.length,i<3?1:0)
    assert.equal(tombstones.rows.length,i===4?1:2)
  }
}

const semantic=({screens,history}:Result)=>({history,screens:screens.map(({waves,elapsedMs,meter,...data})=>data)})
const summarize=({screens}:Result)=>screens.map(({name,elapsedMs,waves,meter})=>({
  name,elapsedMs,rounds:waves.length,operations:waves.flat().length,
  gets:waves.flat().filter(x=>x.startsWith('get:')).length,peak:Math.max(...waves.map(w=>w.length)),
  bytes:meter.coordinator.bytes+meter.partitions[0].bytes}))

test('a single Worker partition overlaps verified publication without changing pinned answers',async t=>{
  const app=await fixture()
  t.after(app.close)
  const timed=process.env.DOTDO_PUBLICATION_RTT==='25'
  const ms=timed?25:0
  const samples=[]
  for (let run=0;run<(timed?3:1);run++) {
    const first=await app.run(run%2===1,ms)
    const second=await app.run(run%2===0,ms)
    const [control,candidate]=run%2?[second,first]:[first,second]
    inspect(control)
    inspect(candidate)
    assert.deepEqual(semantic(control),semantic(candidate))
    samples.push({control:summarize(control),candidate:summarize(candidate)})
    if (timed) console.log(JSON.stringify(samples.at(-1)))
    for (const [i,cut] of candidate.screens.entries()) {
      assert(cut.waves.length<control.screens[i].waves.length,cut.name+' failed to reduce serial round trips')
      assert(cut.waves.flat().length<=control.screens[i].waves.flat().length)
    }
  }
})

test('a failed proof, prior archival, immutable upload, checksum or CAS never publishes an incomplete cut',async t=>{
  const app=await fixture()
  t.after(app.close)
  for (const fault of ['put:audit','put:commits','put:docs','head:rels','put:heads','put:reverseHead']) {
    const expected=semantic(await app.run(false,0,fault))
    const recovered=await app.run(true,0,fault)
    assert.deepEqual(semantic(recovered),expected,fault)
  }
})
