// Explicit, resumable, create-only provisioning. Existing pipelines are never edited.
import assert from 'node:assert/strict'
import { readFile,writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { access, record } from './access.ts'
import { fields,namespace,table,digest } from './fixture.ts'

assert.deepEqual(process.argv.slice(2),['--create','--semantics'])
const {api,list,root,catalog,token}=await access()
const path=new URL('./resources.json',import.meta.url)
const file=await readFile(path,'utf8').catch(e=>{if(e.code!=='ENOENT')throw e})
const state=file?JSON.parse(file):{account:'Semantics.dev',seed:randomBytes(6).toString('hex'),created:new Date().toISOString(),resources:{}}
const save=()=>writeFile(path,JSON.stringify(state,null,2)+'\n')
assert(/^[a-f0-9]{12}$/.test(state.seed))
const bucket='dotdo-iceberg-'+state.seed, base='dotdo_'+state.seed
const all=await Promise.all(['streams','sinks','pipelines'].map(list))
assert(all.every(a=>a.length<20),'No parallel test capacity')
if(!file){
  await writeFile(path,JSON.stringify(state,null,2)+'\n',{flag:'wx'})
}
if(!state.bucket){
  // Cloudflare rejects a duplicate name on create. No configuration is applied until successful creation.
  const b=await api('/r2/buckets','POST',{name:bucket,storage_class:'Standard'})
  assert(record(b) && b.name === bucket)
  state.bucket=bucket
  await save()
}
assert.equal(bucket,state.bucket)
const domains = '/r2/buckets/' + bucket + '/domains/'
const managed = await api(domains + 'managed')
const custom = await api(domains + 'custom')
assert(record(managed) && managed.enabled === false)
assert(record(custom) && Array.isArray(custom.domains) && custom.domains.length === 0)
if(!state.catalog){
  await api(catalog+bucket+'/enable','POST')
  state.catalog=true
  await save()
}
const detail=await api(catalog+bucket)
assert(record(detail) && (detail.id||detail.name||detail.bucket||detail.status||detail.catalog_uri||detail.warehouse))
console.log('Private R2 bucket with catalog',bucket)
const create=async (kind:string,suffix:string,data:Record<string,unknown>)=>{
  const name=base+'_'+suffix
  const existing=(await list(kind)).find(r=>r.name===name)
  if(existing){
    assert.equal(state.resources[kind]?.idHash,digest(existing.id),'Unrecognized resource')
    return existing
  }
  assert(!state.resources[kind],'Previously recorded resource is absent')
  const r=await api(root+kind,'POST',{name,...data})
  assert(record(r) && r.name === name && typeof r.id === 'string' && /^[a-f0-9]{32}$/.test(r.id))
  state.resources[kind]={name,idHash:digest(r.id)}
  await save()
  console.log(kind,name)
  return r
}
const stream=await create('streams','versions',{http:{enabled:false,authentication:true},schema:{fields}})
assert(record(stream.http) && stream.http.enabled === false)
const sink=await create('sinks','iceberg',{type:'r2_data_catalog',format:{type:'parquet',compression:'zstd'},
  config:{bucket,namespace,table_name:table,token,rolling_policy:{file_size_bytes:104857600,interval_seconds:60}}})
assert(record(sink.config) && sink.config.bucket === bucket)
const transform=await create('pipelines','analytics',{sql:'INSERT INTO '+sink.name+' SELECT * FROM '+stream.name})
state.namespace=namespace
state.table=table
state.rollSeconds=60
state.schemaHash=digest(JSON.stringify(fields))
await save()
console.log('Pipeline status',transform.status)
