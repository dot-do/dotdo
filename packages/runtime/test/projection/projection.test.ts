import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'
import { Miniflare } from 'miniflare'
import { Projection, type Query } from '../../src/projection/index.ts'
import { dataset, link, next, repo, scope, source } from './fixtures.ts'

async function start(t: TestContext, persist?: string) {
  const mf = new Miniflare({
    host:'127.0.0.1', port:0, cf:false, modules:true, compatibilityDate:'2026-07-01',
    script:'export default {fetch(){return new Response(null)}}',
    r2Buckets:['INDEX'], r2Persist:persist,
  })
  let disposed:Promise<void> | undefined
  const close = () => disposed ??= mf.dispose()
  t.after(close)
  const files = await mf.getR2Bucket('INDEX')
  return { files, app:new Projection(files), close }
}
const incoming: Query = { kind:'incoming', target:dataset }
const docs: Query = { kind:'where', where:{} }

test('a complete cut includes idle owners and detects missing middle and tail intervals without another write', async t => {
  const {app} = await start(t)
  const a = next(source('a'), { rels:[link(dataset)] })
  const b = next(a, { data:'{"price":"1"}' })
  const c = next(b, { rels:[link(dataset, 1)] })
  const idle = source('idle')
  await assert.rejects(app.publish(scope, [c, idle], [c,a]), /gap|missing/)
  await assert.rejects(app.publish(scope, [c, idle], [a,b]), /gap|missing/)
  await assert.rejects(app.pin(scope), /unavailable/)
  const first = await app.publish(scope, [a, idle], [a,a])
  assert.equal(first.heads.length, 2)
  await assert.rejects(app.publish(scope, [c], [b,c]), /missing|regress|source/)
  await assert.rejects(app.publish(scope, [c,idle], [c]), /gap|missing/)
  await assert.rejects(app.query([scope], docs, {atLeast:[c]}), /unavailable/)
  assert.deepEqual(await app.pin(scope), first)
  const final = await app.publish(scope, [c,idle], [c,a,b,b], {reverse:false})
  assert.deepEqual(await app.publish(scope, [idle,c], [b]), final)
  assert.deepEqual(await app.publish(scope, [idle,c], [c,a,b]), final)
  const conflict = next(a, { data:'{"price":0}' })
  await assert.rejects(app.publish(scope, [c,idle], [conflict]), /conflict|digest/)
  await assert.rejects(app.publish(scope, [c,idle], [a,conflict,c]), /conflict|digest/)
  await assert.rejects(app.publish(scope, [c,idle], [{...c,rels:[]}]), /digest|hash/)
  await assert.rejects(app.query([scope], docs, {atLeast:[conflict]}), /conflict|unavailable|digest/)
  assert.equal((await app.query([scope], incoming, {atLeast:[b]})).rows.length, 0)
  assert.equal((await app.query([scope], incoming, {asOf:[first.commit]})).rows.length, 1)
})

test('tenant, namespace, branch and variant are distinct scopes even with the same IDs and public URLs', async t => {
  const {app} = await start(t)
  const scopes = [scope, {...scope,ns:'books.example/other'}, {...scope,tenant:'hidden'},
    {...scope,branch:'draft'}, {...scope,variant:'test'}, {...scope,env:'prod'}]
  const rows = scopes.map(s => next(source('a',s), {rels:[link(dataset),link(repo)]}))
  for (const [i, row] of rows.entries()) await app.publish(scopes[i], [row], [row])
  const allowed = scopes.slice(0,2)
  const result = await app.query(allowed, incoming)
  assert.deepEqual(result.rows.map(r => r.ns).sort(), allowed.map(s => s.ns).sort())
  assert(result.rows.every(r => r.tenant === scope.tenant && r.branch === scope.branch && r.variant === scope.variant && r.env === scope.env))
  await assert.rejects(app.query([], incoming), /scope/)
  await assert.rejects(app.query([scope,scope], incoming), /scope/)
  await assert.rejects(app.query(allowed, incoming, {asOf:[result.pins[0].commit]}))
  const hidden = await app.pin(scopes[2])
  await assert.rejects(app.query([scope], incoming, {asOf:[hidden.commit]}))
  await assert.rejects(app.query([scope], docs, {atLeast:[rows[2]]}))
  await assert.rejects(app.publish(scope, [rows[0]], [rows[2]]), /source|scope/)
  await assert.rejects(app.query([scope,{...scope,ns:'absent.example'}], docs), /unavailable/)
})

test('owner and type, typed equality and graph keys survive lag, forced compaction, re-generation and time travel', async t => {
  const {app} = await start(t)
  const a = next(source('a'), { rels:[link(dataset),link(repo)] })
  const b = next(source('b'), { rels:[link(dataset),link(repo+'/issues'),link(repo+'-old')] })
  const c = next(source('c'), {type:'Buyer',id:a.id,rels:[link('buyer:42')]})
  const first = await app.publish(scope, [a,b,c], [b,a,c])
  const count = async (q: Query, commit?:string) =>
    (await app.query([scope], q, commit ? {asOf:[commit]} : {})).rows.length
  assert.equal(await count(incoming), 2)
  assert.equal(await count({kind:'point',id:a.id}), 2)
  assert.equal(await count({kind:'point',id:a.id,type:'Buyer'}), 1)
  assert.equal(await count({kind:'outgoing',id:a.id,type:'Buyer'}), 1)
  assert.equal(await count({kind:'incoming',target:'buyer:42'}), 1)
  for (const [match,n] of [['exact',1],['base',2],['domain',3]] as const)
    assert.equal(await count({kind:'incoming',target:repo,match}), n)
  assert.equal(await count({kind:'where',where:{price:1,stock:true,sale:null}}), 3)
  assert.equal(await count({kind:'where',where:{absent:null}}), 0)
  assert.equal(await count({kind:'where',where:{toString:null}}), 0)
  const d = next(a, {rels:[link(dataset,1)],data:'{"price":"1"}'})
  const second = await app.publish(scope, [d,b,c], [d], {reverse:false})
  assert.equal(await count({kind:'where',where:{price:1}}), 2)
  assert.equal(await count({kind:'where',where:{price:'1'}}), 1)
  assert.equal(await count(incoming), 1)
  assert.equal(await count({kind:'outgoing',id:a.id,type:a.type}), 1)
  await app.compactReverse(scope)
  assert.equal(await count(incoming), 1)
  const e = next(b, {deleted:1,rels:b.rels.map(r => link(r.ref,1)),event:'delete'})
  await app.publish(scope, [d,e,c], [e], {compact:true, reverse:false})
  assert.equal(await count(incoming), 0)
  assert.equal(await count({...incoming, includeDeleted:true}), 2)
  assert.equal(await count(docs), 2)
  assert.equal(await count({...docs,includeDeleted:true}), 3)
  const restored = next(source('a',scope,2), {id:'restored'})
  await app.publish(scope, [restored,e,c], [restored])
  assert.equal(await count({kind:'incoming',target:repo,match:'domain'}), 0)
  assert.equal(await count({kind:'point',id:a.id,type:a.type}), 0)
  await assert.rejects(app.query([scope], docs, {atLeast:[a]}))
  await app.compactReverse(scope)
  assert.equal(await count(incoming, first.commit), 2)
  assert.equal(await count(incoming, second.commit), 1)
  assert.equal(await count({kind:'incoming',target:repo,match:'domain'}, first.commit), 3)
  const imposter = next(c, {id:'restored',type:'Print'})
  await assert.rejects(app.publish(scope,[restored,e,imposter],[imposter]), /owner/)
})

test('crash before head, restart, exact replay into an empty bucket, and missing immutable data', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'dotdo-index-'))
  const a = next(source('a'), {rels:[link(dataset)]})
  const b = next(a, {data:'{"price":2}',rels:[link(dataset,1)]})
  try {
    const first = await start(t,temp)
    const pin = await first.app.publish(scope, [a], [a])
    await assert.rejects(first.app.publish(scope, [b], [b], {failBeforeHead:true}), /injected/)
    await first.close()
    const {app,files} = await start(t,temp)
    assert.deepEqual(await app.pin(scope), pin)
    await app.publish(scope, [b], [b])
    const empty = await start(t)
    await empty.app.publish(scope, [b], [b,a,b])
    for (const q of [docs, incoming, {...incoming,includeDeleted:true}, {kind:'outgoing',id:a.id,includeDeleted:true}] as Query[]) {
      const expected = await app.query([scope], q)
      const rebuilt = await empty.app.query([scope], q)
      assert.deepEqual(rebuilt.rows, expected.rows)
      assert.deepEqual(rebuilt.pins[0].heads, expected.pins[0].heads)
    }
    const parts = await files.list({prefix:'docs/'})
    assert(parts.objects.length > 0)
    await files.delete(parts.objects.map(p => p.key))
    await assert.rejects(app.query([scope], docs), /unavailable/)
    await app.query([scope], incoming)
  } finally {
    t.after(() => rm(temp, {recursive:true,force:true}))
  }
})

test('a real worker publishes Parquet and a second isolate pins and reads the same head', async t => {
  const bundle = await build({ entryPoints:[resolve(import.meta.dirname,'worker.ts')], bundle:true,
    external:['cloudflare:*','node:*'],write:false,format:'esm',platform:'neutral',conditions:['browser'],mainFields:['module','main'] })
  const worker = {script:bundle.outputFiles[0].text,modules:true as const,
    compatibilityDate:'2026-07-14',compatibilityFlags:['nodejs_compat'],r2Buckets:{INDEX:'shared'}}
  const mf = new Miniflare({host:'127.0.0.1',port:0,cf:false,workers:[
    {...worker,name:'one'}, {...worker,name:'two',routes:['two.local/*']},
  ]})
  t.after(() => mf.dispose())
  const a = next(source('a'),{rels:[link(dataset)]})
  const b = next(source('b'),{rels:[link(dataset)]})
  const published = await mf.dispatchFetch('https://one.local/',{method:'POST',body:JSON.stringify([a,b])})
  assert(published.ok)
  const pin = await published.json()
  const result = await mf.dispatchFetch('https://two.local/')
  const read = await result.json() as {pins:unknown[],rows:unknown[]}
  assert.deepEqual(read.pins,[pin])
  assert.equal(read.rows.length,2)
})

test('point reads skip row groups, meter footers and fail closed on budget and changed data',async t => {
  const {app,files} = await start(t)
  const rows = [next(source('a'),{id:'0000'})]
  for (let i=1;i<1024;i++) {
    const prior = rows.at(-1)!
    rows.push(next(prior,{id:String(i).padStart(4,'0'),data:JSON.stringify({random:prior.digest})}))
  }
  await app.publish(scope,[rows.at(-1)!],rows)
  const point = {kind:'point',id:'0600'} as const
  const one = await app.query([scope],point)
  assert.equal(one.rows.length,1)
  assert.equal(one.rows[0].digest,rows[600].digest)
  assert.equal(one.stats.groups,4)
  assert.equal(one.stats.ranges,2)
  assert(one.stats.footerBytes > 0)
  const all = await app.query([scope],docs)
  assert.equal(all.rows.length,rows.length)
  assert(one.stats.bytes < all.stats.bytes)
  await assert.rejects(app.query([scope],point,{maxBytes:one.stats.bytes-1}), /budget/)
  const [file] = (await files.list({prefix:'docs/'})).objects
  await files.put(file.key,new Uint8Array(file.size))
  await assert.rejects(app.query([scope],point), /unavailable/)
})

test('competing publishers do not reveal speculative heads or lose the previous committed cut',async t => {
  const {app} = await start(t)
  const a = next(source('a'),{rels:[link(dataset)]})
  const b = next(a,{data:'{"state":"b"}'})
  const c = next(a,{data:'{"state":"c"}'})
  const base = await app.publish(scope,[a],[a])
  const race = await Promise.allSettled([app.publish(scope,[b],[b]),app.publish(scope,[c],[c])])
  assert.equal(race.filter(r => r.status === 'fulfilled').length,1)
  const current = await app.pin(scope)
  const winner = race[0].status === 'fulfilled' ? b : c
  assert.equal(current.heads[0].digest,winner.digest)
  assert.equal((await app.query([scope],docs,{asOf:[base.commit]})).rows[0].digest,a.digest)
  await assert.rejects(app.publish(scope,[a],[a]), /regression/)
  const invalid = next(winner,{deleted:1})
  await assert.rejects(app.publish(scope,[invalid],[invalid]), /live edges/)
})

test('lagging reverse scans remain exact across automatic compaction and changed partition counts', async t => {
  const {files} = await start(t)
  const app = new Projection(files,{buckets:4,reverseBuckets:2})
  let a = next(source('a'),{rels:[link(dataset)]})
  const b = next(source('b'),{rels:[link(dataset)]})
  const base = await app.publish(scope,[a,b],[a,b])
  for (let i=0;i<8;i++) {
    a = next(a,{rels:[link(dataset,i%2 ? 0:1)]})
    await app.publish(scope,[a,b],[a],{reverse:false})
    const answer = await app.query([scope],incoming)
    assert.equal(answer.rows.length,i%2 ? 2:1)
    assert(answer.stats.pendingFiles > 0)
    assert.equal((await app.query([scope],incoming,{asOf:[base.commit]})).rows.length,2)
  }
  const changed = new Projection(files,{reverseBuckets:8})
  await changed.compactReverse(scope)
  assert.equal((await app.query([scope],incoming)).stats.pendingFiles,0)
  assert.equal((await app.query([scope],incoming)).rows.length,2)
  const parts = await files.list({prefix:'reverse/'})
  await files.delete(parts.objects.filter(p => p.key.endsWith('.parquet')).map(p => p.key))
  await assert.rejects(app.query([scope],incoming), /unavailable/)
  await app.compactReverse(scope)
  assert.equal((await app.query([scope],incoming)).rows.length,2)
})

test('typed point queries short-circuit newest-first across deltas and respect tombstones', async t => {
  const {files} = await start(t)
  const app = new Projection(files,{parallelReads:4})
  let a = next(source('a'),{id:'shared',type:'Print',data:'{"v":1}'})
  let b = next(source('b'),{id:'shared',type:'Buyer',data:'{"v":1}'})
  await app.publish(scope,[a,b],[a,b],{reverse:false})
  a = next(a,{id:'shared',type:'Print',data:'{"v":2}'})
  await app.publish(scope,[a,b],[a],{reverse:false})
  const live = await app.query([scope],{kind:'point',type:'Print',id:'shared'})
  assert.equal(live.rows.length,1)
  assert.equal(live.rows[0].digest,a.digest)
  assert.equal(live.stats.reads,2) // manifest + newest delta only
  a = next(a,{id:'shared',type:'Print',deleted:1,data:''})
  await app.publish(scope,[a,b],[a],{reverse:false})
  const tomb = await app.query([scope],{kind:'point',type:'Print',id:'shared'})
  assert.equal(tomb.rows.length,0)
  assert.equal(tomb.stats.reads,2)
  const withDeleted = await app.query([scope],{kind:'point',type:'Print',id:'shared',includeDeleted:true})
  assert.equal(withDeleted.rows.length,1)
  assert.equal(withDeleted.rows[0].digest,a.digest)
  const otherType = await app.query([scope],{kind:'point',type:'Buyer',id:'shared'})
  assert.equal(otherType.rows.length,1)
  assert.equal(otherType.rows[0].digest,b.digest)
})
