import { readFile,writeFile } from 'node:fs/promises'
import { build } from 'esbuild'
import assert from 'node:assert/strict'
import { access } from './access.ts'
import { withWorker } from '../transport/pipeline-worker.mjs'
import { fields,digest,example } from './fixture.ts'

assert.deepEqual(process.argv.slice(2),['--semantics'])
const {account,control,list}=await access()
const cfg=JSON.parse(await readFile(new URL('./resources.json',import.meta.url),'utf8'))
assert.equal(cfg.schemaHash,digest(JSON.stringify(fields)))
const entries=await Promise.all(['streams','sinks','pipelines'].map(async kind=>{
  const rec=cfg.resources[kind]
  const item=(await list(kind)).find((x:{name:string})=>x.name===rec.name)
  assert(item && digest(item.id)===rec.idHash)
  return item
}))
const [stream,sink,pipeline]=entries
assert(stream.http.enabled===false && pipeline.status==='running' && sink.config.bucket===cfg.bucket &&
  sink.config.namespace===cfg.namespace && sink.config.table_name===cfg.table)
const start=Date.now()
const {deliveries,scope}=example(start)
const {outputFiles}=await build({absWorkingDir:import.meta.dirname,entryPoints:['producer.ts'],bundle:true,
  define:{BATCH:JSON.stringify(deliveries)},format:'esm',write:false})
const cleanup={}
const result={scope,start,deliveryCount:deliveries.length,cleanup,confirmation:null as unknown}
try{
  await withWorker({account,token:control,bindings:[{name:'EVENTS',type:'pipelines',stream:stream.id}],
    script:outputFiles[0].text,cleanup,settleMs:35000},async (post:(path:string)=>Promise<{count:number}>)=>{
      const sent=await post('/send')
      result.confirmation=sent
      console.log({start,sent})
      assert.equal(sent.count,deliveries.length)
    })
}finally{
  await writeFile(new URL('./sent-'+start+'.json',import.meta.url),JSON.stringify(result,null,2)+'\n',{flag:'wx'})
  console.log({start,cleanup})
}
