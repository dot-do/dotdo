import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,readFile,readdir,rename,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {posters,start} from './start.ts'
import {connect} from '../src/client.ts'
import {writer,type Space} from '../src/definition.ts'

for (const intake of ['scan','checkpoint'] as const) test(intake+' advances a complete vector during continuous incomplete delivery',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dotdo-prefix-'))
  const live:Space={...posters,owners:['one','two'],order:'vector'}
  const dev=await start(dir,[live],[live],intake)
  t.after(async()=>{await dev.close();await rm(dir,{recursive:true,force:true})})
  const client=connect(dev.url,dev.token)
  const owner=(id:string)=>client.owner(live,writer(live,'Post',id))
  const a='a'
  let b='b'
  while(writer(live,'Post',a)===writer(live,'Post',b)) b+='b'
  const update=(id:string,n:number)=>owner(id).mutate({type:'Post',id,act:id+n,key:id+n,
    event:'update',step:0,data:JSON.stringify({n})})
  const opening=await update(a,1)
  const base=await client.sync(live)
  const blocked=await update(a,2)
  // Flush without moving the head, then hide only this interval.
  await assert.rejects(client.sync(live,{failBeforeHead:true}),/injected/)
  const archive=join(dir,'archive')
  const batch=await Promise.all((await readdir(archive)).filter(k=>k.endsWith('.ndjson')).map(async k=>({
    path:join(archive,k),text:await readFile(join(archive,k),'utf8')})))
  const hidden=batch.find(f=>f.text.includes(blocked.digest))!
  assert(hidden && hidden.text.trimEnd().split('\n').every(line=>JSON.parse(line).digest===blocked.digest))
  const missing=join(dir,'hidden')
  await rename(hidden.path,missing)
  const tail=await update(a,3)
  let visible=await update(b,1)
  const probe={kind:'where' as const,where:{}}
  await assert.rejects(client.sync(live,{repair:false}),/missing sink/)
  await assert.rejects(connect(dev.url,dev.read).advance(live),/forbidden/)
  for(let i=1;i<=3;i++) {
    if (i>1) visible=await update(b,i)
    const {pin,meter}=await client.advance(live,{compact:i===2,reverse:false})
    assert.equal(pin.heads.find(h=>h.owner===opening.owner)?.digest,opening.digest)
    assert.equal(pin.heads.find(h=>h.owner===visible.owner)?.digest,visible.digest)
    assert(meter.complete)
    assert.equal((await client.query([live],probe,{atLeast:[visible]})).rows.length,2)
    await assert.rejects(client.query([live],probe,{atLeast:[tail]}),/unavailable/)
    assert.equal((await owner(a).status()).pending,2)
    assert.equal((await owner(b).status()).pending,0)
  }
  await rename(missing,hidden.path)
  const recovered=await client.sync(live,{repair:false})
  assert.equal(recovered.heads.find(h=>h.owner===tail.owner)?.digest,tail.digest)
  assert.equal((await owner(a).status()).pending,0)
  assert.equal((await client.query([live],probe,{asOf:[base.commit]})).rows.length,1)
})
