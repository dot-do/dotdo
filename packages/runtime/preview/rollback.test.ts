import assert from 'node:assert/strict'
import {mkdtemp,readdir,readFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import type {Receipt} from 'digital-objects/durable-contract'
import type {Pin} from '../src/projection/model.ts'
import {connect} from '../src/client.ts'
import {writer,type Space} from '../src/definition.ts'
import {openFileAudit} from '../test/oracle/archive.ts'
import {auditHistory} from '../test/oracle/history.ts'
import {posters,start} from '../test/start.ts'
import {confirmManaged} from './managed.ts'
import {rehearseRollback} from './rollback.ts'

for(const profile of ['scan','compact'] as const)
test(profile+' shadow checks bind the override and replacement to independent audited cuts',async t=>{
  const root=await mkdtemp(join(tmpdir(),'dotdo-rollback-'))
  const live:Space={...posters,owners:['east','west'],order:'vector'}
  const sample={...live,ns:'sample.invalid/test'},hidden={...live,tenant:'hidden'}
  const dev=await start(root,[live,sample,hidden],[live],profile)
  t.after(async()=>{await dev.close();await rm(root,{recursive:true,force:true})})
  const operator=connect(dev.url,dev.admin),reader=connect(dev.url,dev.read)
  const target='https://schema.org.ai/Dataset'
  const owner=(id:string)=>operator.owner(live,writer(live,'Post',id))
  let second='1'
  while (writer(live,'Post','0')===writer(live,'Post',second)) second=String(Number(second)+1)
  for (const id of ['0',second]) {
    await owner(id).mutate({type:'Post',event:'create',id,act:'post'+id,key:'post'+id,step:0,
      data:'{"price":1}',rels:[{verb:'about',ref:target,deleted:0}]})
  }
  async function auditedCurrent(deletion?:Receipt,pin?:Pin){
    const owners=live.owners.map(o=>operator.owner(live,o))
    const heads=await Promise.all(owners.map(async o=>(await o.status()).committed))
    const truth=auditHistory(heads,(await Promise.all(owners.map(o=>o.history()))).flat())
    const audit=openFileAudit(truth,'local')
    const archive=join(root,'archive')
    for (const file of await readdir(archive)) {
      if (file.endsWith('.ndjson')) audit.accept(file,await readFile(join(archive,file)))
    }
    const proof=audit.finish()
    assert(proof.complete)
    if(pin && deletion)await confirmManaged(truth,live,async()=>proof,operator,undefined,undefined,{pin,digest:deletion.digest})
    return truth
  }
  const old=await operator.sync(live)
  const prior=await auditedCurrent()
  const tail=await owner('0').mutate({type:'Post',id:'0',event:'unlink',key:'unlink',act:'unlink',
    step:0,rels:[{verb:'about',ref:target,deleted:1}]})
  await operator.sync(live)
  const stages:string[]=[]
  const plan:Parameters<typeof rehearseRollback>[0]={operator,reader,live,sample,hidden,old,prior,tail,
    target,second,auditedCurrent,
    async waitForPoint(deletion){
      await operator.sync(live,{reverse:false,compact:true})
      return reader.query([live],{kind:'point',type:'Post',id:second,includeDeleted:true},{atLeast:[deletion]})
    },
    async record(stage,details){
      const text=JSON.stringify(details)
      for(const credential of [dev.admin,dev.read,dev.token]) assert(!text.includes(credential))
      stages.push(stage)
    }}
  // Returning the right count and commit with one wrong field must prevent
  // activation. Check the untouched flag and owner before the valid trial.
  await assert.rejects(rehearseRollback({...plan,reader:{...reader,async query(...args){
    const answer=await reader.query(...args)
    if (args[1].kind==='incoming') answer.rows[0].id='altered'
    return answer
  }}}),/unexpected or duplicate row/)
  assert.equal(stages.length,0)
  assert.equal((await operator.readPins(live)).incoming,null)
  assert.equal((await owner(second).get('Post',second))?.deleted,0)

  const result=await rehearseRollback(plan)
  assert.equal(stages.length,3)
  assert.deepEqual(result.before,result.active)
  assert.deepEqual(result.candidate,result.restored)
  assert.equal(result.before.queries,8)
  assert.equal(result.candidate.queries,8)
  assert.equal(result.before.deletedEdges,0)
  assert.equal(result.candidate.deletedEdges,2)
  assert.equal(result.candidate.deletedDocuments,1)
  assert.equal(result.candidate.owners,2)
  assert.equal((await operator.readPins(live)).incoming,null)
})
