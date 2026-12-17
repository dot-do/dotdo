import assert from 'node:assert/strict'
import { readFile,writeFile } from 'node:fs/promises'
import { access } from './access.ts'
import { example,namespace,table,digest } from './fixture.ts'
import { start as local } from '../local.mjs'
import { R2SqlEngine } from '../../../packages/analytics/src/r2-sql.ts'

const start=Number(process.argv[3])
assert(['--local','--semantics'].includes(process.argv[2]) && Number.isSafeInteger(start))
const {scope,mutations,deliveries}=example(start)
const period={start:new Date(start),end:new Date(start+mutations.length)}
const expectedTypes=[{type:'Dataset',mutations:500},{type:'Repository',mutations:1500}]
const selected=deliveries.filter(r=>r.ns===scope.ns && r.tenant===scope.tenant && r.environment===scope.environment
  && r.gen===scope.gen && r.branch===scope.branch)
const fingerprint=(rows:string[])=>digest(JSON.stringify(rows.sort()))
const expectedLive=[...new Map(mutations.map(row=>[row.id,row])).values()].filter(row=>!row.deleted)
const expected=fingerprint(expectedLive.map(row=>row.id+'@'+row.seq))
assert.equal(expectedLive.length,1400)

const app=await local({buckets:4})
const begin=Date.now()
let accepted=0
try{
  const inputs=selected.map(row=>({...row,rels:JSON.parse(row.rels),
    h:BigInt('0x'+digest(row.data).slice(0,16)).toString()}))
  for(let i=0;i<inputs.length;i+=200){
    const n=await app.ingest(inputs.slice(i,i+200))
    assert(typeof n==='number')
    accepted+=n
  }
  assert.equal(accepted,2000)
  for(const r of await app.flush())assert(r && typeof r==='object' && !('gaps' in r && r.gaps))
  const response=await app.read({ns:scope.ns,branch:scope.branch,columns:['id','seq']})
  assert(response && typeof response==='object' && 'rows' in response && Array.isArray(response.rows))
  const {rows}=response
  assert.equal(fingerprint(rows.map((row:{id:string,seq:number})=>row.id+'@'+row.seq)),expected)
}finally{await app.close()}
const parquet={accepted,live:expectedLive.length,liveDigest:expected,elapsedMs:Date.now()-begin}
console.log({parquet})
if(process.argv[2]==='--local')process.exit(0)
const cfg=JSON.parse(await readFile(new URL('./resources.json',import.meta.url),'utf8'))
const {account,token,sql}=await access()
const engine=new R2SqlEngine({accountId:account,bucket:cfg.bucket,token,namespace,table,scope})
const queries=[]
for(const metric of ['mutations','mutationsByType']){
  const before=Date.now()
  const {data,metrics}=await engine.query({metrics:[metric],period,filters:{orgId:scope.tenant}})
  assert.deepEqual(data,metric==='mutations'?[{mutations:accepted}]:expectedTypes)
  const evidence={metric,elapsedMs:Date.now()-before,data,metrics}
  queries.push(evidence)
  console.log(evidence)
}

// Bounded fixture-only queries. Only a generated integer enters the URL namespace.
const where=`tenant='test-org' AND environment='preview' AND ns='example.invalid/catalog/${start}' AND branch='main' AND gen=1 AND ts_ms >= ${start} AND ts_ms < ${start+2000}`
const scoped=`FROM dotdo.mutations_v1 WHERE ${where}`
// The dedicated synthetic table includes five sentinel scopes. Compare every field
// and multiplicity before attributing their absence in scoped results to isolation.
const fields=['tenant','environment','ns','branch','gen','obj','seq','type','id','ts_ms','deleted','data','rels','h']
const serialize=(row:Record<string,unknown>)=>JSON.stringify(fields.map(f=>String(row[f])))
const raw=`SELECT ${fields.map(k=>'"'+k+'"').join(',')} FROM dotdo.mutations_v1
  WHERE (ns='example.invalid/catalog/${start}' OR ns='other.invalid')
  AND ts_ms >= ${start} AND ts_ms < ${start+2000} LIMIT 2206`
const auditStart=Date.now()
const full=await sql(cfg.bucket,raw)
assert(full.result?.rows,'Full fixture read failed')
const got=full.result.rows.map(serialize)
const rawHash=fingerprint(got)
assert.equal(got.length,deliveries.length)
assert.equal(rawHash,fingerprint(deliveries.map(serialize)))
const audit={metric:'allDeliveries',elapsedMs:Date.now()-auditStart,count:got.length,hash:rawHash,
  metrics:{bytes_scanned:full.result.metrics.bytes_scanned,files_scanned:full.result.metrics.files_scanned}}
queries.push(audit)
console.log(audit)
const pages=[
  ['positions',`SELECT obj,seq,h ${scoped} ORDER BY obj,seq,h LIMIT 2201`,
    selected.map(r=>r.obj+'@'+r.seq+'@'+r.h)],
  ['latest',`WITH ranked AS (SELECT id, seq, deleted, ROW_NUMBER() OVER (PARTITION BY obj,id ORDER BY seq DESC) AS rn ${scoped}) SELECT id,seq FROM ranked WHERE rn=1 AND deleted=0 ORDER BY id LIMIT 1601`,
    expectedLive.map(r=>r.id+'@'+r.seq)]
] as const
for(const [metric,statement,want] of pages){
  const before=Date.now()
  const {result,status,code}=await sql(cfg.bucket,statement)
  assert(result?.rows,metric+' query failed: HTTP '+status+' code '+code)
  const rows=result.rows.map((r:{obj:string,seq:number,h:string,id:string})=>
    metric==='latest'?r.id+'@'+r.seq:r.obj+'@'+r.seq+'@'+r.h)
  assert.equal(rows.length,want.length,metric+' count')
  const hash=fingerprint(rows)
  assert.equal(hash,fingerprint(want))
  const evidence={metric,elapsedMs:Date.now()-before,count:rows.length,hash,
    metrics:{bytes_scanned:result.metrics.bytes_scanned,files_scanned:result.metrics.files_scanned}}
  queries.push(evidence)
  console.log(evidence)
}
const report={start,checkedAt:new Date().toISOString(),scope,parquet,queries}
await writeFile(new URL('./verified-'+start+'-'+Date.now()+'.json',import.meta.url),JSON.stringify(report,null,2)+'\n',{flag:'wx'})
