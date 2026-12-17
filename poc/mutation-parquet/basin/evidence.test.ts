import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { example,digest,fields } from './fixture.ts'

const start=1797519632444
// Pin the schema used by this run independently of the operator's current inventory.
const schemaHash = '2125614e0d35821ace053fa6393c5ee6875b8016d555debde0fa23550c6e13a2'
const receipt=(name:string)=>JSON.parse(readFileSync(new URL('./'+name+'.json',import.meta.url),'utf8'))
const report=receipt('verified-'+start+'-1797519811680')
const {deliveries,mutations,scope}=example(start)
const metric=(name:string)=>report.queries.find((q:{metric:string})=>q.metric===name)
const hash=(rows:string[])=>digest(JSON.stringify(rows.sort()))

test('all columns, repetitions and all five control records reached the isolated Iceberg table',()=>{
  const rows=deliveries.map(row=>JSON.stringify(fields.map(f=>String(row[f.name as keyof typeof row]))))
  assert.equal(digest(JSON.stringify(fields)),schemaHash)
  assert.equal(rows.length,2205)
  assert.equal(metric('allDeliveries').count,rows.length)
  assert.equal(metric('allDeliveries').hash,hash(rows))
  const sent=receipt('sent-'+start)
  assert(sent.cleanup.workerAbsent && sent.cleanup.unauthorizedStatus===403)
  assert.equal(sent.confirmation.count,rows.length)
  const {samples}=receipt('visibility-'+start)
  assert.equal(samples.at(-1).count,deliveries.filter(r=>r.ns===scope.ns).length)
  assert(samples.some((s:{count:number})=>s.count===0))
})

test('SQL and Parquet agree on scoped positions, type counts and live revisions',()=>{
  const selected=deliveries.filter(r=>r.ns===scope.ns && r.tenant===scope.tenant && r.gen===scope.gen
    && r.environment===scope.environment && r.branch===scope.branch)
  assert.equal(selected.length,2200)
  assert.equal(metric('positions').hash,hash(selected.map(r=>r.obj+'@'+r.seq+'@'+r.h)))
  assert.deepEqual(metric('mutations').data,[{mutations:mutations.length}])
  assert.equal(report.parquet.accepted,mutations.length)
  assert.deepEqual(metric('mutationsByType').data,['Dataset','Repository'].map(type=>({
    type,mutations:mutations.filter(r=>r.type===type).length
  })))
  const live=[...new Map(mutations.map(r=>[r.id,r])).values()].filter(r=>!r.deleted)
  assert.equal(report.parquet.live,live.length)
  assert.equal(metric('latest').count,live.length)
  assert.equal(metric('latest').hash,hash(live.map(r=>r.id+'@'+r.seq)))
  assert.equal(report.parquet.liveDigest,metric('latest').hash)
})
