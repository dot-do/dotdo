import {test,type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtempSync,rmSync,readFileSync,writeFileSync,unlinkSync,utimesSync,renameSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {PackedArchive,pin,seal} from './packs.ts'
import {verifyCopy} from './packs-verify.ts'

const digest=(b:Buffer)=>createHash('sha256').update(b).digest('hex')
function setup(t:TestContext,count=3) {
  const dir=mkdtempSync(join(tmpdir(),'dotdo-pack-fixture-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const members=Array.from({length:count},(_,i)=>{
    const body=Buffer.from(JSON.stringify({owner:'writer-'+i%2,seq:i,t:'🍒'})+'\n')
    return {body,key:digest(body)+'.ndjson'}
  }).reverse()
  const expected=new Map(members.map(m=>[m.key,m.body]))
  const keys=[...expected.keys()].sort()
  const open=()=>new PackedArchive(dir,pin(keys))
  return {dir,members,keys,expected,open}
}

test('interrupted seal can restart with loose, linked and duplicate copies',async t=>{
  const {dir,members,keys,expected,open}=setup(t)
  for(const {key,body} of members) writeFileSync(join(dir,key),body)
  for(const stop of ['synced','linked'] as const) {
    assert.throws(()=>seal(dir,members,stop),/interrupted/)
    verifyCopy(dir,expected)
    assert.deepEqual(await open().inventory(),keys)
  }
  assert.equal(seal(dir,members),seal(dir,members))
  for(const key of keys) unlinkSync(join(dir,key))
  verifyCopy(dir,expected)
  const restarted=open()
  assert.deepEqual(await restarted.inventory(),keys)
  for(const {key,body} of members) assert(restarted.read(key).body.equals(body))
  assert.throws(()=>restarted.read('../other'))
  await assert.rejects(new PackedArchive(dir,pin(keys.slice(1))).inventory())
})

test('reject missing packs at inventory and after discovery',async t=>{
  const {dir,members,expected,keys,open}=setup(t)
  const path=join(dir,seal(dir,members))
  const reader=open()
  await reader.inventory()
  unlinkSync(path)
  assert.throws(()=>reader.read(keys[0]))
  await assert.rejects(reader.inventory())
  await assert.rejects(open().inventory())
  assert.throws(()=>verifyCopy(dir,expected))
})

test('reject same-size, backdated replacement and a corrupt member under a new outer checksum',async t=>{
  const {dir,members,expected,keys,open}=setup(t)
  const path=join(dir,seal(dir,members))
  const reader=open()
  await reader.inventory()
  const bad=readFileSync(path)
  bad[bad.length-2]^=1
  writeFileSync(path,bad)
  utimesSync(path,1,1)
  assert.throws(()=>reader.read(keys[0]))
  await assert.rejects(reader.inventory())
  assert.throws(()=>seal(dir,members))
  renameSync(path,join(dir,digest(bad)+'.pack'))
  await assert.rejects(open().inventory())
  assert.throws(()=>verifyCopy(dir,expected))
})

test('refuse malformed frames, unrecognized files, duplicate keys and excessive counts',async t=>{
  const {dir,members,open}=setup(t)
  assert.throws(()=>seal(dir,[members[0],members[0]]))
  assert.throws(()=>seal(dir,Array.from({length:129},()=>members[0])))
  assert.throws(()=>seal(dir,[{key:members[1].key,body:members[0].body}]))
  const bad=Buffer.from('[1,[["../escape",2]] ]\n{}')
  writeFileSync(join(dir,digest(bad)+'.pack'),bad)
  await assert.rejects(open().inventory())
  unlinkSync(join(dir,digest(bad)+'.pack'))
  seal(dir,members)
  writeFileSync(join(dir,'unrecognized'),'')
  await assert.rejects(open().inventory())
})

test('concurrent disappearance invalidates the whole inventory',async t=>{
  const {dir,members,keys,open}=setup(t,40)
  for(const {key,body} of members) writeFileSync(join(dir,key),body)
  const reader=open()
  const active=reader.inventory() // the first 32 members are already hashed
  unlinkSync(join(dir,keys[0]))
  await assert.rejects(active)
  assert.throws(()=>reader.read(keys[1]))
})
