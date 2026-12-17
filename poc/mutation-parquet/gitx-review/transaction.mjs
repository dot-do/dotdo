// Real sibling ref transaction and schema on an ephemeral local SQLite DO.
// Only the fixture target exists in this isolated ref transaction.
import { Miniflare } from 'miniflare'
import { buildModule } from '../build.mjs'
import assert from 'node:assert/strict'

const {text:script}=await buildModule({stdin:{resolveDir:import.meta.dirname,contents:`
import { PushTransaction } from '../../../../gitx/src/storage/push-transaction.ts'
import { SchemaManager } from '../../../../gitx/src/do/schema.ts'
export class Probe {
  constructor(ctx) { this.s=ctx.storage }
  async fetch(){
    await new SchemaManager(this.s).initializeSchema()
    const log={}
    const name='refs/heads/main'
    const target='a'.repeat(40)
    const tx=new PushTransaction(this.s,{async hasObject(sha){return sha===target}})
    try { log.tx=await tx.execute([{refName:name,oldSha:'0'.repeat(40),newSha:target}]) }
    catch(e){ log.error=e.message }
    log.before=this.s.sql.exec('SELECT target FROM refs WHERE name=?',name).toArray()
    if(!log.before.length) this.s.transactionSync(()=>{
      this.s.sql.exec("INSERT INTO refs (name,target) VALUES (?,?)",name,target)
    })
    log.after=this.s.sql.exec('SELECT target FROM refs WHERE name=?',name).toArray()
    try{ log.web=this.s.sql.exec('SELECT sha FROM refs WHERE name=?',name).toArray() }
    catch(e){ log.webError=e.message }
    return Response.json(log)
  }
}
export default {fetch(req,env){return env.REPO.getByName('test').fetch(req)}}
`}})
const mf=new Miniflare({host:'127.0.0.1',port:0,cf:false,modules:true,compatibilityDate:'2026-07-01',
  script,durableObjects:{REPO:{className:'Probe',useSQLite:true}}})
try{
  const r=await mf.dispatchFetch('http://localhost/check')
  assert(r.ok)
  const report=await r.json()
  // The control insert cannot establish whether the transaction worked.
  const expected=[{target:'a'.repeat(40)}]
  if (report.error) {
    assert.match(report.error,/BEGIN TRANSACTION/)
    assert.deepEqual(report.before,[])
  } else {
    assert.equal(report.tx.success,true)
    assert.deepEqual(report.before,expected)
  }
  assert.deepEqual(report.after,expected)
  console.log(JSON.stringify(report,null,2))
}finally{await mf.dispose()}
