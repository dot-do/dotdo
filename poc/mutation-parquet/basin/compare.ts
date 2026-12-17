import assert from 'node:assert/strict'
import { readFile,writeFile } from 'node:fs/promises'
import { access } from './access.ts'
import { example,namespace,table,digest,fields } from './fixture.ts'
import { start as local } from '../local.mjs'
import { R2SqlEngine } from '../../../packages/analytics/src/index.ts'

const start=Number(process.argv[3])
assert(['--local','--semantics'].includes(process.argv[2]) && Number.isSafeInteger(start))
const {scope,mutations,deliveries}=example(start)
const period={start:new Date(start),end:new Date(start+mutations.length)}
const expectedTypes=[{type:'Dataset',mutations:500},{type:'Repository',mutations:1500}]
const selected=deliveries.filter(r=>r.ns===scope.ns && r.tenant===scope.tenant && r.environment===scope.environment
  && r.gen===scope.gen && r.branch===scope.branch)
const fingerprint=(rows:string[])=>digest(JSON.stringify(rows.sort()))
const revision=(row:Record<string,unknown>)=>`${row.id}@${row.seq}`
const expectedLive=[...new Map(mutations.map(row=>[row.id,row])).values()].filter(row=>!row.deleted)
const expected=fingerprint(expectedLive.map(revision))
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
  assert.equal(accepted,mutations.length)
  for(const r of await app.flush())assert(r && typeof r==='object' && !('gaps' in r && r.gaps))
  const response=await app.read({ns:scope.ns,branch:scope.branch,columns:['id','seq']})
  assert(response && typeof response==='object' && 'rows' in response && Array.isArray(response.rows))
  const {rows}=response
  assert.equal(fingerprint(rows.map(revision)),expected)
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

// Query one extra row so a duplicate cannot be hidden by the limit.
type Row = Record<string,unknown>
async function audit(metric:string,statement:string,want:Row[],serialize:(row:Row)=>string){
  const before=Date.now()
  const {result,status,code}=await sql(cfg.bucket,`${statement} LIMIT ${want.length+1}`)
  assert(result?.rows,metric+' query failed: HTTP '+status+' code '+code)
  assert.equal(result.rows.length,want.length,metric+' count')
  const hash=fingerprint(result.rows.map(serialize))
  assert.equal(hash,fingerprint(want.map(serialize)),metric+' digest')
  const evidence={metric,elapsedMs:Date.now()-before,count:result.rows.length,hash,
    metrics:{bytes_scanned:result.metrics.bytes_scanned,files_scanned:result.metrics.files_scanned}}
  queries.push(evidence)
  console.log(evidence)
}
// Check every field and all five controls before comparing scoped results.
const source=`FROM ${namespace}.${table} WHERE ts_ms >= ${start} AND ts_ms < ${period.end.getTime()}`
const scoped=`${source} AND tenant='${scope.tenant}' AND environment='${scope.environment}'
  AND ns='${scope.ns}' AND branch='${scope.branch}' AND gen=${scope.gen}`
await audit('allDeliveries',`SELECT ${fields.map(f=>'"'+f.name+'"').join(',')} ${source}
  AND (ns='${scope.ns}' OR ns='other.invalid')`,deliveries,
  row=>JSON.stringify(fields.map(f=>String(row[f.name]))))
await audit('positions',`SELECT obj,seq,h ${scoped} ORDER BY obj,seq,h`,selected,
  row=>`${row.obj}@${row.seq}@${row.h}`)
await audit('latest',`WITH ranked AS (
    SELECT id, seq, deleted, ROW_NUMBER() OVER (PARTITION BY obj,id ORDER BY seq DESC) AS rn ${scoped}
  ) SELECT id,seq FROM ranked WHERE rn=1 AND deleted=0 ORDER BY id`,expectedLive,revision)
const report={start,checkedAt:new Date().toISOString(),scope,parquet,queries}
await writeFile(new URL('./verified-'+start+'-'+Date.now()+'.json',import.meta.url),JSON.stringify(report,null,2)+'\n',{flag:'wx'})
