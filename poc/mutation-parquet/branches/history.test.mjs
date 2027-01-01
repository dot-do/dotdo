import assert from 'node:assert/strict'
import test from 'node:test'
import { start } from '../local.mjs'
import { fixture, idOf } from '../fixture.mjs'
import { History } from './history.mjs'
import { openGitMirror } from './gitx.mjs'

const ns='team.test', ref='https://schema.org.ai/Dataset'
const doc=(v,linked=true)=>({type:'Place',data:{v},content:'',rels:linked?[{verb:'type',ref}]:[]})
const edit=(id,value)=>({id,value})
async function setup(t) {
  const app=await start({policy:{defaults:{reverseEdges:'global'}}})
  t.after(()=>app.close())
  await app.ingest(Array.from({length:40},(_,i)=>({...fixture(ns,i+1),rels:i?[{verb:'near',ref:'x',deleted:0}]:[{verb:'type',ref,deleted:0}]})))
  await app.flush()
  const h=app.history(ns)
  return {app,h,first:await h.capture()}
}
test('fork shares immutable files, isolates concurrent edits and preserves both Git parents',async t=>{
  const {h,app,first}=await setup(t)
  const git=await openGitMirror()
  t.after(git.close)
  const sync=async(branch,prev)=>git.sync(await h.record(branch),prev)
  await sync('main',null)
  const before=(await app.files.list()).objects.length
  await h.fork('feature/a',first)
  assert.equal((await app.files.list()).objects.length,before+1)
  await sync('feature/a',null)
  const side=await h.edit('feature/a',first,[edit(idOf(0),null),edit('new',doc(1))])
  await sync('feature/a',first)
  const main=await h.edit('main',first,[edit(idOf(2),doc(2))])
  await sync('main',first)
  await assert.rejects(h.edit('main',first,[edit('stale',doc(0))]),/stale/)
  assert.deepEqual(await h.backlinks(first,ref),[idOf(0)])
  assert.deepEqual(await h.backlinks(side,ref),['new'])
  const source={branch:'feature/a',commit:side}
  const {commit,conflicts}=await h.merge('main',main,source)
  assert.deepEqual(conflicts,[])
  assert.deepEqual(await h.backlinks(commit,ref),['new',idOf(2)])
  assert.deepEqual(await h.get(commit,'new'),doc(1))
  assert.equal(await h.get(commit,idOf(0)),null)
  assert.equal((await h.get(first,idOf(0))).data.revision,1)
  assert.equal((await h.merge('main',commit,source)).commit,commit)
  await sync('main',main)
  assert.deepEqual(git.read(ns,'main').parents,[main,side])
  assert.deepEqual(git.read(ns,'main'),await h.record('main'))
  const next=await h.edit('feature/a',side,[edit('new',doc(3,false))])
  const update=await h.merge('main',commit,{branch:'feature/a',commit:next})
  assert.equal(update.base,side)
  assert.deepEqual(await h.backlinks(update.commit,ref),[idOf(2)])
  await assert.rejects(new History(app,'other.test').get(first,'new'),/scope/)
})
test('variants require promotion, conflicting delete/edit has no partial publication',async t=>{
  const {h,first}=await setup(t)
  await h.fork('trial/red',first,{variant:true})
  const exp=await h.edit('trial/red',first,[edit(idOf(0),doc('red')),edit('second',doc('link'))])
  const main=await h.edit('main',first,[edit(idOf(0),null)])
  const src={branch:'trial/red',commit:exp}
  await assert.rejects(h.fork('bypass',exp),/promotion/)
  await assert.rejects(h.merge('main',main,src),/promotion/)
  const plan=await h.merge('main',main,src,{promote:true})
  assert.equal(plan.conflicts.length,1)
  assert.equal(plan.conflicts[0].ours,null)
  assert.equal((await h.ref('main')).commit,main)
  assert.equal(await h.get(main,'second'),null)
  const fix=await h.merge('main',main,src,{promote:true,resolutions:[edit(idOf(0),doc('selected',false))]})
  assert.deepEqual(await h.get(fix.commit,idOf(0)),doc('selected',false))
  assert.deepEqual(await h.backlinks(fix.commit,ref),['second'])
  assert.deepEqual(await h.get(exp,idOf(0)),doc('red'))
})
test('a malformed ref cannot bypass promotion and point lookups require a key',async t=>{
  const {h,app,first}=await setup(t)
  await assert.rejects(h.get(first),/invalid key/)
  const branch='trial'
  await assert.rejects(h.fork(branch,first,{variant:'false'}),/invalid variant/)
  await h.fork(branch,first,{variant:true})
  const commit=await h.edit(branch,first,[edit('new',doc('trial'))])
  await assert.rejects(h.merge('main',first,{branch,commit},{promote:'false'}),/promotion/)
  const key=await h.key(branch)
  const original=await (await app.files.get(key)).json()
  for(const patch of [{kind:undefined},{kind:'other'},{version:2},{kind:'branch'}]){
    await app.files.put(key,JSON.stringify({...original,...patch}))
    await assert.rejects(h.ref(branch),/wrong ref/)
    await assert.rejects(h.record(branch),/wrong ref/)
    await assert.rejects(h.merge('main',first,{branch,commit}),/wrong ref/)
    await assert.rejects(h.edit(branch,commit,[edit('new',doc('changed'))]),/wrong ref/)
  }
  assert.equal((await h.ref('main')).commit,first)
})

test('merging into an unchanged branch reads its state once, then skips replay',async t=>{
  const {h,first}=await setup(t)
  await h.fork('side',first)
  const source={branch:'side',commit:await h.edit('side',first,[edit('new',doc(1))])}
  const state=t.mock.method(h,'state')
  const pin={...source}
  const merging=h.merge('main',first,pin)
  pin.commit=first // reusing the caller's object must not change the merge
  const {commit}=await merging
  assert.deepEqual(await h.merge('main',commit,source),{commit,conflicts:[]})
  assert.deepEqual(state.mock.calls.map(call=>call.arguments[0]),[first,source.commit])
  assert.deepEqual(await h.get(commit,'new'),doc(1))
})

test('publication uses compare-and-swap and fails closed on unavailable files',async t=>{
  const {h,app,first}=await setup(t)
  await assert.rejects(h.fork('main',first),/exists/)
  const writers=await Promise.allSettled(['left','right'].map(v=>h.edit('main',first,[edit('changed',doc(v))])))
  assert.equal(writers.filter(r=>r.status==='fulfilled').length,1)
  const {commit,tree}=await h.record('main')
  const {delta}=await h.load('trees',tree)
  await app.files.delete(delta.name)
  await assert.rejects(h.get(commit,'changed'),/overlay/)
  assert.equal(await h.get(first,'changed'),null)
})
