import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,readFileSync,existsSync,symlinkSync,writeFileSync} from 'node:fs'
import {rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {test,type TestContext} from 'node:test'
import {canonical,sealVersion,sha256,ZERO,type Head,type Version} from 'digital-objects/durable-contract'
import {recover} from './paged-recovery.ts'

const scope={tenant:'synthetic',env:'local',ns:'recovery.example',branch:'main',variant:'control'}
const initial=(owner:string):Head=>({...scope,owner,gen:1,epoch:1,obj:sha256(owner),seq:'0',digest:ZERO})
const position=(v:Version):Head=>({...initial(v.owner),seq:v.seq,digest:v.digest})
const edge={verb:'about',ref:'https://schema.org.ai/Dataset',deleted:0 as const}
function change(previous:Head,options:Partial<Omit<Version,'schema'|'digest'|'h'>>={}) {
  const {digest:prev,...rest}=previous
  const seq=String(BigInt(previous.seq)+1n)
  return sealVersion({...rest,seq,prev,ts:1,step:0,actor:'writer',session:'owner',act:'act-'+seq,
    source:'digital-objects',id:'post-'+previous.owner,type:'Post',event:'update',
    data:'{"revision":'+seq+'}',content:'',deleted:0,rels:[],...options})
}
const one=change(initial('A'),{rels:[edge]})
const two=change(position(one),{deleted:1,rels:[{...edge,deleted:1}],data:''})
const live=change(initial('B'),{rels:[edge],content:'café ✈'})
const wire=(...rows:Version[])=>rows.map(v=>canonical(v)+'\n').join('')
function fixture(t:TestContext) {
  const root=mkdtempSync(join(tmpdir(),'dotdo-paged-'))
  t.after(()=>rm(root,{force:true,recursive:true}))
  let id=0
  return (contents:string[],heads:Head[])=>{
    const dir=join(root,String(++id)),archive=join(dir,'archive')
    mkdirSync(archive,{recursive:true})
    const files=contents.map(raw=>{
      const key=sha256(raw)+'.ndjson'
      writeFileSync(join(archive,key),raw,{flag:'wx'})
      return key
    }).sort()
    const checkpoint=join(dir,'checkpoint.json')
    const json=JSON.stringify({heads,inventorySHA256:sha256(files.map(k=>k+'\n').join(''))})
    writeFileSync(checkpoint,json)
    const dst=join(dir,'out')
    return {dir,source:{archive,checkpoint,sha256:sha256(json)},dst,files,ready:join(dst,'verified.json')}
  }
}

test('isolated recovery reopens the full vector, including an idle owner, cross-file retries and tombstones',async t=>{
  const make=fixture(t)
  const heads=[position(live),initial('idle'),position(two)]
  const f=make([wire(two),wire(one,two),wire(live)],heads)
  const answer=await recover(f.source,f.dst)
  const bytes=readFileSync(f.ready,'utf8')
  assert.equal(sha256(bytes),answer.sha256)
  assert.deepEqual(JSON.parse(bytes).pin.heads,[position(two),position(live),initial('idle')])
  const m=answer.stats
  assert.deepEqual([m.files,m.versions,m.positions,m.duplicates,m.docs,m.edges],[3,4,3,1,2,2])
  assert(m.proofReads>0 && m.queryReads>0 && m.inputBytes>m.uniqueBytes)
  await assert.rejects(recover(f.source,f.dst),/EEXIST/)
  assert.equal(readFileSync(f.ready,'utf8'),bytes)
})

test('full verification precedes the first page, including missing owners and conflicting or out-of-scope tails',async t=>{
  const make=fixture(t)
  const other=change(initial('A'),{content:'different'})
  const wrong=change(position(one),{prev:other.digest})
  const cases:[string[],Head[],RegExp][]=[
    [[wire(two)],[position(two)],/gap/],
    [[wire(one)],[position(two)],/head mismatch/],
    [[wire(one,two)],[position(one)],/tail/],
    [[wire(one,wrong)],[position(wrong)],/broken chain/],
    [[wire(one)],[position(other)],/head mismatch/],
    [[wire(one),wire(other)],[position(one)],/conflicting replay/],
    [[wire(one,live)],[position(one)],/unexpected route/],
    [[wire(one)],[{...position(one),epoch:2}],/unexpected route/],
    [[wire(one)],[{...position(one),branch:'other'}],/unexpected route/],
    [[wire(one)],[position(one),position(one)],/duplicate owner/],
    [[wire(one)],[position(one),position(live)],/head mismatch/],
    [[wire({...one,content:'corrupt'})],[position(one)],/digest_mismatch/],
    [[' '+wire(one)],[position(one)],/invalid local row/],
    [[wire(one).trimEnd()],[position(one)],/incomplete member/],
    [['x'.repeat(2<<20)],[position(one)],/row budget/],
  ]
  for(const [raw,heads,pattern] of cases) {
    const f=make(raw,heads)
    await assert.rejects(recover(f.source,f.dst),pattern)
    assert(!existsSync(f.ready) && !existsSync(join(f.dst,'r2')))
  }
})

test('trusted checkpoint, complete file identities, original bytes and a separate output are mandatory',async t=>{
  const make=fixture(t)
  const single=()=>make([wire(one)],[position(one)])
  let f=single()
  await assert.rejects(recover({...f.source,sha256:ZERO},f.dst),/untrusted checkpoint/)
  f=single()
  await assert.rejects(recover(f.source,join(f.source.archive,'out')),/inside source/)
  f=single()
  writeFileSync(join(f.source.archive,f.files[0]),wire(one).replace('post-A','post-a'))
  await assert.rejects(recover(f.source,f.dst),/digest_mismatch|member checksum/)
  f=single()
  writeFileSync(join(f.source.archive,sha256(wire(two))+'.ndjson'),wire(two))
  await assert.rejects(recover(f.source,f.dst),/changed inventory/)
  f=single()
  symlinkSync(f.source.checkpoint,join(f.source.archive,'unexpected'))
  await assert.rejects(recover(f.source,f.dst),/unexpected archive member/)
})

test('a private intermediate head is never a completed recovery after interruption',async t=>{
  const make=fixture(t)
  const rows:Version[]=[]
  let end=initial('A')
  for(let i=0;i<513;i++) {
    const v=change(end)
    rows.push(v)
    end=position(v)
  }
  const f=make([wire(...rows)], [end])
  const stop=new AbortController()
  await assert.rejects(recover(f.source,f.dst,{signal:stop.signal,onPage(n) {
    assert.equal(n,1)
    stop.abort()
  }}),/aborted/)
  assert(!existsSync(f.ready))
  await assert.rejects(recover(f.source,f.dst),/EEXIST/)
})

test('a changed source under a previously scanned key aborts at terminal recheck',async t=>{
  const f=fixture(t)([wire(one)],[position(one)])
  await assert.rejects(recover(f.source,f.dst,{onPage() {
    writeFileSync(join(f.source.archive,f.files[0]),wire(one).replace('post-A','post-a'))
  }}),/member checksum/)
  assert(!existsSync(f.ready))
})

test('sealed window reconstruction checks each retained length and hash against contiguous authoritative rows',async t=>{
  const f=fixture(t)([wire(one),wire(one,two)],[position(two)])
  const evidence=join(f.source.archive,'evidence.sqlite')
  const db=new DatabaseSync(evidence)
  try {
    db.exec('CREATE TABLE journal(owner,seq,raw); CREATE TABLE objects(key,hash,bytes); CREATE TABLE events(kind,value)')
    db.prepare('INSERT INTO events VALUES(?,?)').run('cut',JSON.stringify({final:true,target:{heads:[position(two)]}}))
    for(const v of [one,two]) db.prepare('INSERT INTO journal VALUES(?,?,?)').run(v.owner,Number(v.seq),canonical(v))
    for(const k of f.files) db.prepare('INSERT INTO objects VALUES(?,?,?)').run(
      k,k.slice(0,64),readFileSync(join(f.source.archive,k)).length)
  } finally {db.close()}
  const seal=()=>createHash('sha256').update(readFileSync(evidence)).digest('hex')
  const sha256=seal()
  const result=await recover({evidence,sha256},f.dst)
  assert.equal(result.source,'reconstructed')
  assert.equal(result.stats.duplicates,1)
  const changed=new DatabaseSync(evidence)
  try {changed.exec('DELETE FROM journal WHERE seq=2')} finally {changed.close()}
  await assert.rejects(recover({evidence,sha256},f.dst+'2'),/untrusted evidence/)
  await assert.rejects(recover({evidence,sha256:seal()},f.dst+'3'),/incomplete retained reconstruction/)
})

test('over 16 MiB of unique changes, out of order, bounded pages and complete reopened historical proofs',
  {skip:process.env.PAGED_RECOVERY_LARGE!=='1'},async t=>{
    const members:string[]=[]
    let end=initial('A')
    for(let i=0;i<9;i++) {
      let body=''
      for(let j=0;j<32;j++) {
        const row=change(end,{content:'_'.repeat(64<<10)})
        body+=wire(row)
        end=position(row)
      }
      members.unshift(body)
    }
    const f=fixture(t)(members,[end])
    const result=await recover(f.source,f.dst)
    const {stats:m}=result
    assert(m.inputBytes===m.uniqueBytes && m.inputBytes>16<<20 && m.positions===288)
    assert(m.pages>=9 && m.maxPageRows<=512 && m.maxPageBytes<=2<<20)
    assert(m.proofReads>=m.pages && m.docs===1 && !m.edges)
    console.log('large synthetic result',JSON.stringify(result))
  })
