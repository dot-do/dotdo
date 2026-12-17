import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Miniflare} from 'miniflare'
import {sha256} from 'digital-objects/durable-contract'
import {archive} from '../../src/archive.ts'
import {connect} from '../../src/client.ts'
import {validateDefinition} from '../../src/definition.ts'
import {bundleWorker} from '../../src/local.ts'
import {latest,root} from '../../src/projection/audit.ts'
import {Files} from '../../src/projection/files.ts'
import {reverseState} from '../../src/projection/parts.ts'
import {posters} from '../start.ts'

test('restoring an archived cut requires the current compactable projection before backup or fence',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dotdo-restore-projection-'))
  const token=crypto.randomUUID()
  const definition=validateDefinition({spaces:[posters],intake:'checkpoint',expires:Date.now()+600000,
    principals:[{actor:'ops',session:'test',hash:sha256(token),scopes:[posters],write:true,operate:true}]})
  const mf=new Miniflare({script:await bundleWorker(),modules:true,host:'127.0.0.1',port:0,cf:false,
    compatibilityDate:'2026-07-14',compatibilityFlags:['nodejs_compat'],bindings:{DEFINITION:definition,FAULT_TEST:'local'},
    durableObjects:{OWNERS:{className:'Owner',useSQLite:true},REGISTRY:{className:'Registry',useSQLite:true}},
    serviceBindings:{ARCHIVE:await archive(dir)},r2Buckets:['INDEX']})
  t.after(async()=>{try{await mf.dispose()} finally{await rm(dir,{recursive:true,force:true})}})
  const app=connect(String(await mf.ready),token)
  const bucket=await mf.getR2Bucket('INDEX')
  const owner=posters.owners[0]
  const source=app.owner(posters,owner)
  const first={type:'Entry',id:'1',event:'create',act:'a',key:'a',step:0,data:'{}'}
  const initial=await source.mutate(first)
  await assert.rejects(app.restore(posters,{owner,expected:initial,commit:'0'.repeat(64)}),/unpublished scope/)
  assert.equal((await bucket.list({prefix:'recovery/'})).objects.length,0)
  const prior=await app.sync(posters)
  await source.mutate({...first,key:'b',act:'b',event:'edit',data:'{"edited":true}',
    rels:[{verb:'about',ref:'https://example.com',deleted:0}]})
  const pin=await app.sync(posters)
  const expected=pin.heads[0]
  const request={owner,expected,commit:prior.commit}
  const current=(await latest(new Files(bucket),posters))!.value
  assert.equal(current.docs.length,2)
  const head='heads/'+root(posters)+'.json'
  const old=await (await bucket.get('commits/'+prior.commit+'.json'))!.text()
  const reject=async(key:string,error:RegExp,replace?:string,commit=prior.commit)=>{
    const bytes=await (await bucket.get(key))!.arrayBuffer()
    if (replace===undefined) await bucket.delete(key)
    else await bucket.put(key,replace)
    assert.equal((await app.query([posters],{kind:'where',where:{}},{asOf:[prior.commit]})).rows.length,1)
    await assert.rejects(app.restore(posters,{...request,commit}),error)
    const [entry]=await app.inventory(posters) as {active:boolean,restore?:unknown,retired:unknown[]}[]
    assert(entry.active && !entry.restore && !entry.retired.length,'failed preflight must leave the route open')
    assert.deepEqual((await source.status()).committed,expected)
    assert.equal((await bucket.list({prefix:'recovery/'})).objects.length,0)
    await bucket.put(key,bytes)
  }
  await reject(current.docs[1].name,/missing or changed Parquet fragment/)
  await reject(current.rels[0].name,/missing or changed Parquet fragment/,'broken')
  const reverse=(await reverseState(new Files(bucket),posters))!.value
  await reject(reverse.parts[0].name,/missing or changed Parquet fragment/)
  await reject('audit/'+current.proof+'.json',/missing receipt proof/)
  await reject('audit/'+current.proof+'.json',/changed metadata/,'[]')
  await reject('audit/'+current.proof+'.json',/missing receipt proof/,undefined,pin.commit)
  await reject(head,/stale projection/,old)
  await reject(head,/unpublished scope/)
  const collision='commits/'+current.commit+'.json'
  await bucket.put(collision,old)
  await assert.rejects(app.restore(posters,request),/changed metadata/)
  assert.equal((await bucket.list({prefix:'recovery/'})).objects.length,0)
  await bucket.delete(collision)
  const receipt=await source.mutate({...first,key:'c',act:'c',expectedHead:expected})
  assert.equal(receipt.obj,expected.obj)
  const final=await app.sync(posters)
  const restored=await app.restore(posters,{...request,expected:final.heads[0]})
  assert.equal(restored.heads[0].gen,2)
  assert.equal(restored.heads[0].seq,'1')
})
