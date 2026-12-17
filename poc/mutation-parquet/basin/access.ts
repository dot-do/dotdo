import { readFile } from 'node:fs/promises'
import { parseEnv } from 'node:util'
import { session } from '../transport/pipeline-session.mjs'
import assert from 'node:assert/strict'

export async function access() {
  const {account,token:control}=await session()
  const local=process.env.BASIN_ENV_FILE
  const auth=local ? parseEnv(await readFile(local,'utf8')) : process.env
  const token=auth.WRANGLER_BASIN_SQL_AUTH_TOKEN ?? auth.CF_SEMANTICS_TOKEN
  assert(token,'Provide the Semantics.dev Catalog / SQL credential via BASIN_ENV_FILE or environment')
  const base='https://api.cloudflare.com/client/v4/accounts/'+account
  const catalog='/r2-catalog/'
  const root='/pipelines/v1/'
  async function api(path:string,method='GET',payload?:unknown) {
    const res=await fetch(base+path,{method,redirect:'error',signal:AbortSignal.timeout(30000),
      headers:{authorization:'Bearer '+control,'content-type':'application/json'},
      body:payload===undefined?undefined:JSON.stringify(payload)})
    const data=await res.json().catch(()=>({}))
    if(!res.ok||!data.success)throw Error(method+' '+path.split('/')[1]+' HTTP '+res.status+' code '+Number(data.errors?.[0]?.code))
    if(Array.isArray(data.result)&&data.result_info?.total_count!=null)
      assert(data.result_info.total_count===data.result.length,'incomplete inventory')
    return data.result
  }
  async function list(kind:string){return api(root+kind+'?per_page=100')}
  async function sql(bucket:string,query:string){
    const res=await fetch('https://api.sql.cloudflarestorage.com/api/v1/accounts/'+account+'/basin-sql/query/'+bucket,{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(30000),headers:{authorization:'Bearer '+token,
        'content-type':'application/json'},body:JSON.stringify({query})})
    const body=await res.json().catch(()=>({}))
    return {status:res.status,code:Number(body.errors?.[0]?.code)||null,result:body.success?body.result:null}
  }
  return {account,token,control,api,sql,root,catalog,list}
}
if(import.meta.main){
  assert.deepEqual(process.argv.slice(2),['--semantics'])
  const {list,sql}=await access()
  const streams=await list('streams'),sinks=await list('sinks'),pipes=await list('pipelines')
  const probe=sinks.find((s:{name:string})=>s.name==='sb_poc_pipe_iceberg')
  console.log({streams:streams.length,sinks:sinks.length,pipelines:pipes.length,iceberg:!!probe})
  assert(probe?.config?.bucket==='sb-poc-pipe' && probe.config.namespace==='sb' && probe.config.table_name==='events')
  const r=await sql(probe.config.bucket,'EXPLAIN SELECT COUNT(*) FROM sb.events')
  console.log({status:r.status,code:r.code,explained:!!r.result})
}
