import assert from 'node:assert/strict'
import { readFile,writeFile } from 'node:fs/promises'
import { setTimeout as wait } from 'node:timers/promises'
import { access } from './access.ts'
import { mutationCount,namespace,table,testScope } from './fixture.ts'

const start=Number(process.argv[3])
assert(process.argv[2]==='--semantics'&&Number.isSafeInteger(start))
const read=async (name:string)=>JSON.parse(await readFile(new URL('./'+name+'.json',import.meta.url),'utf8'))
const {bucket}=await read('resources')
const {confirmation,deliveryCount}=await read('sent-'+start)
const {sql}=await access()
const samples=[]
const expected=deliveryCount-1 // The namespace filter excludes one control.
const query=`SELECT COUNT(*) AS deliveries FROM ${namespace}.${table}
  WHERE ns = '${testScope(start).ns}' AND ts_ms >= ${start} AND ts_ms < ${start+mutationCount}`
for(let i=0;i<16;i++){
  const issued=Date.now()
  const {result,status,code}=await sql(bucket,query)
  const count=Number(result?.rows?.[0]?.deliveries)
  const sample={issuedAfterMs:issued-confirmation.started,receivedAfterMs:Date.now()-confirmation.started,
    status,code,count:Number.isFinite(count)?count:null,bytes:result?.metrics?.bytes_scanned,files:result?.metrics?.files_scanned}
  samples.push(sample)
  console.log(sample)
  if(count>=expected || status===403)break
  await wait(7500)
}
await writeFile(new URL('./visibility-'+start+'.json',import.meta.url),JSON.stringify({start,samples},null,2)+'\n',{flag:'wx'})
assert.equal(samples.at(-1)?.count,expected)
