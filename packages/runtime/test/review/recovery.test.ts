import {test} from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {mkdtemp,stat,readFile,writeFile,readdir,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {createHash} from 'node:crypto'
import {connect} from '../../src/client.ts'
import {exportRecovery,verifyRecovery} from '../../src/recovery.ts'
import {start,posters} from '../start.ts'

test('operator can recover lost sale evidence, never another grant, tail, generation or corrupted page',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'owner-recovery-'))
  const dev=await start(join(dir,'dev'))
  t.after(async()=>{await dev.close();await rm(dir,{recursive:true,force:true})})
  const scope={tenant:posters.tenant,env:posters.env,ns:posters.ns,branch:posters.branch,variant:posters.variant}
  const owner=connect(dev.url,dev.token).owner(scope,'posters')
  const blank=(await owner.status()).committed
  const empty=await exportRecovery(dev.url,dev.admin,blank,join(dir,'blank'))
  await verifyRecovery(join(dir,'blank'),empty)
  const edition={type:'Edition',id:'last-print',step:0}
  await owner.mutate({...edition,act:'open',key:'init',event:'create',expected:'0',data:'{"remaining":1,"next":8}'})
  const sale={...edition,act:'order',key:'order-7',event:'reserve',reserve:{order:'order:7'}}
  const lost=connect(dev.url,dev.token,async(...args)=>{
    const response=await fetch(...args)
    assert(response.ok)
    await response.arrayBuffer()
    throw Error('lost_response')
  })
  await assert.rejects(lost.owner(scope,'posters').mutate(sale),/lost_response/)
  const pin=(await owner.status()).committed
  await owner.mutate({...edition,id:'another',act:'new',key:'tail',event:'create',data:'{}'})
  const file=join(dir,'evidence')
  await assert.rejects(exportRecovery(dev.url,dev.read,pin,file),/forbidden/)
  await assert.rejects(exportRecovery(dev.url,dev.admin,{...pin,gen:pin.gen+1},file))
  await assert.rejects(exportRecovery(dev.url,dev.admin,{...pin,ns:'hidden'},file))
  assert.deepEqual((await readdir(dir)).sort(),['blank','dev'])
  const manifest=await exportRecovery(dev.url,dev.admin,pin,file,{limit:1})
  assert.equal(manifest.pages,2)
  assert.equal((await stat(file)).mode&0o077,0)
  await verifyRecovery(file,manifest)
  const original=await readFile(file,'utf8')
  const pages=original.trimEnd().split('\n').map(line=>JSON.parse(line))
  assert.deepEqual(pages[1].page.receipts[0],await owner.mutate(sale))
  assert(!original.includes(dev.admin) && !original.includes(dev.token))
  await assert.rejects(exportRecovery(dev.url,dev.admin,pin,file),/EEXIST/)
  assert.equal(await readFile(file,'utf8'),original)
  await assert.rejects(verifyRecovery(file,{...manifest,sha256:'0'.repeat(64)}))
  for(const data of [original.replace('order-7','other-7'),original.slice(0,-1),
      original.split('\n').reverse().join('\n'),original+original]) {
    await writeFile(file,data)
    await assert.rejects(verifyRecovery(file,{...manifest,bytes:Buffer.byteLength(data),sha256:createHash('sha256').update(data).digest('hex')}))
  }
})
