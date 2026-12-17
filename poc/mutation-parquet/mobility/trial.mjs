import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { logical, scope } from './scope.mjs'

const toHash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex')
const target='https://schema.org.ai/Dataset'
const update=(n,body,refs=[target])=>({op:'op-'+n,id:'row-'+n,body,refs})
const seed=Array.from({length:128},(_,i)=>update(i,'initial-'+i+' '+toHash(i)))
const changes=[
  [update(128,'during-first-copy'),{...update(1,'new',[target+'/1']),op:'edit-1'}, {...update(2,null,[]),op:'remove-2'}],
  [{...update(3,null,[]),op:'remove-3'}, {...update(128,'updated-on-self',['https://github.com/vercel/next.js']),op:'edit-128'}]
]
const onHost=update(129,'created-on-self')
const onReturn=update(130,'back-on-managed')

// Independent reference state built from requests, not the replica being checked.
function oracle() {
  const docs=new Map(), receipts=[]
  const applied=rows=>rows.forEach(({id,op,body,refs})=>{
    const seq=receipts.length+1
    receipts.push({op,seq,hash:toHash([op,id,body,refs])})
    if(body===null)docs.delete(id)
    else docs.set(id,{id,body,seq,refs})
  })
  const verify=({image,hash})=>{
    assert.equal(image.high,receipts.length)
    assert.deepEqual(image.scope,scope)
    const items=[...docs.keys()].sort().map(k=>docs.get(k))
    assert.deepEqual(image.docs,items.map(({id,body,seq})=>({id,body,seq})))
    assert.deepEqual(image.edges,items.flatMap(({id,refs})=>refs.map(ref=>({id,verb:'type',ref}))))
    assert.deepEqual(image.receipts,receipts)
    assert.equal(toHash(image),hash)
    return {changes:image.high,docs:image.docs.length,edges:image.edges.length,hash}
  }
  return {applied,verify}
}

export async function exercise({local,remote,runtime,live=false,namespace='emulated',faults=false},report) {
  const state=oracle()
  Object.assign(report,{runtime,scope,live,moves:[]})
  const api=async (fn,cmd,expect)=>{
    const r=await fn({scope:logical,...cmd})
    assert.equal(r.rejected,expect,cmd.action+' '+(r.rejected??'accepted')+' expected '+(expect??'success'))
    return r
  }
  const dir=(action,data={},expect)=>api(remote,{action,...data},expect)
  const {selection,ingress}=await dir('plan')
  report.ingress=ingress
  report.placement=selection
  assert(selection.name && (!live||selection.colo && selection.colo===selection.anchor),'No matching return candidate')
  const owner=(epoch,action,data={},expect)=>api(epoch===2?local:remote,
    {epoch,action,name:selection.name,anchor:selection.anchor,namespaceKey:namespace,...data},expect)
  const register=async epoch=>{
    const proof=await owner(epoch,'identify')
    const m=await dir('register',{proof})
    assert.equal(m.physical,proof.payload.physical)
    if(epoch===3)assert.equal(m.observed,selection.anchor)
    return proof
  }
  const observe=async epoch=>dir('observe',{proof:await owner(epoch,'identify')})
  const inspect=async (epoch,status='current')=>{
    const {entries,route,observations}=await dir('inventory')
    assert.equal(route.epoch,epoch)
    assert.equal(entries.filter(r=>r.status==='current').length,1)
    assert.equal(route.status,status)
    assert.equal(route.logical,logical)
    assert.equal(new Set(entries.map(r=>r.physical)).size,entries.length)
    return {entries,route,observations}
  }
  const routed=async (epoch,action,data={})=>{
    const {route}=await inspect(epoch)
    const r=await api(route.provider==='self'?local:remote,{epoch:route.epoch,action,name:route.name,...data})
    if(r.proof)assert.equal(r.proof.payload.physical,route.physical)
    return r
  }
  const write=async (epoch,rows)=>{
    const result=await routed(epoch,'write',{rows})
    assert.equal(result.duplicates,0)
    state.applied(rows)
  }
  const first=await register(1)
  const ready=await owner(1,'bootstrap')
  await owner(1,'activate',{proof:await dir('switch',{ready})})
  await write(1,seed)
  const origin=await inspect(1)
  assert.equal(origin.route.physical,first.payload.physical)
  report.initial=state.verify(await owner(1,'read'))
  if(faults){
    await owner(1,'write',{rows:[update(140,'must-rollback'),update(1,'conflicting')]},'divergent-retry')
    for(const row of [null,update(140,'invalid\ud800'),update(140,'duplicate-edge',[target,target])])
      await owner(1,'write',{rows:[row]},'invalid-change')
    state.verify(await owner(1,'read'))
  }
  for(const epoch of [1,2]) {
    const next=epoch+1
    await register(next)
    const start=Date.now()
    const base=await owner(epoch,'checkpoint')
    const initial=state.verify(base)
    const plan={proof:base.proof,image:base.image}
    if(faults) {
      const corrupt=structuredClone(plan)
      corrupt.image.docs[0].body='bad'
      await owner(next,'stage',corrupt,'bad-image')
    }
    const loaded=await owner(next,'stage',plan)
    const destination=await dir('authorize',{loaded})
    const copyMs=Date.now()-start
    await owner(next,'write',{rows:[seed[0]]},'inactive-or-stale')
    // Source edits are committed after snapshot and before fencing.
    const tailRows=changes[epoch-1]
    await write(epoch,tailRows)
    const pause=Date.now()
    const {seal,tail}=await owner(epoch,'freeze',{proof:base.proof,destination})
    assert.equal(tail.length,tailRows.length)
    if(faults){
      const torn=tail.slice(1)
      await owner(next,'catchup',{tail:torn,seal},'wrong-tail')
      await inspect(epoch)
      await owner(next,'stage',plan)
    }
    const prepared=await owner(next,'catchup',{tail,seal})
    if(faults) {
      await owner(next,'catchup',{tail,seal})
      await dir('switch',{ready:prepared,seal:{...seal,mac:'?'}},'invalid-proof')
      const bad=structuredClone(seal)
      bad.payload.high++
      await dir('switch',{ready:prepared,seal:bad},'invalid-proof')
    }
    const grant=await dir('switch',{ready:prepared,seal})
    if(faults){
      // Lost grant response. Old and staged owners both reject writes.
      await owner(epoch,'write',{rows:[seed[0]]},'inactive-or-stale')
      await owner(next,'write',{rows:[seed[1]]},'inactive-or-stale')
      const retry=await dir('switch',{ready:prepared,seal})
      assert.equal(grant.mac,retry.mac)
    }
    await owner(next,'activate',{proof:grant})
    if(faults)await owner(next,'activate',{proof:grant}) // lost activation response
    const fenceToActiveMs=Date.now()-pause
    await owner(epoch,'write',{rows:[update(141,'stale')]},'inactive-or-stale')
    await owner(epoch,'read',{},'inactive-or-stale')
    assert.equal((await owner(next,'write',{rows:[tailRows[0],seed[0]]})).duplicates,2)
    const cut=state.verify(await owner(next,'read'))
    assert.equal(cut.hash,seal.payload.hash)
    const {route,entries}=await inspect(next)
    assert.equal(entries[epoch-1].status,'fenced')
    assert.equal(route.checksum,cut.hash)
    report.moves.push({from:epoch,to:next,copyMs,fenceToActiveMs,initial,cut,tail:tail.length,
      snapshotBytes:Buffer.byteLength(JSON.stringify(base.image)),oldOwnerReadAndWriteRejected:true,duplicates:2})
    await write(next,[next===2?onHost:onReturn])
    if(next===2){
      assert((await local('restart')).restarted)
      report.afterRestart=state.verify(await routed(2,'read'))
    }
  }
  await observe(3)
  const {entries,observations}=await inspect(3)
  assert(observations.length>=4)
  report.directory=entries.map(({physical,namespaceKey,logical,...info})=>({
    ...info,physicalHash:toHash(physical),namespaceHash:toHash(namespaceKey)
  }))
  report.observations=observations.map(({epoch,observed,measured,evidence})=>({epoch,observed,measured,evidence}))
  report.final=state.verify(await routed(3,'read'))
  assert.equal(report.final.changes,135)
  report.faults=faults
}
