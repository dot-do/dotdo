import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {mkdtemp,readdir,readFile,rm,writeFile,stat} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {execFileSync} from 'node:child_process'
import {gzipSync} from 'node:zlib'
import {parseArgs} from 'node:util'
import {runTrial} from './driver.ts'
import {bundleWorker,local} from '../src/local.ts'
import {connect} from '../src/client.ts'
import {sha256} from 'digital-objects/durable-contract'
import type {Space} from '../src/definition.ts'

const {values}=parseArgs({options:{
  frozen:{type:'string'},owners:{type:'string',default:'1'},rate:{type:'string',default:'10'},seconds:{type:'string',default:'4'},
  projectors:{type:'string',default:'1'},interval:{type:'string',default:'250'},variant:{type:'string',default:'control'}
}})
const owners=Number(values.owners),rate=Number(values.rate),seconds=Number(values.seconds),intervalMs=Number(values.interval)
assert([1,10,100].includes(owners) && ['control','checkpoint'].includes(values.variant!))
const projectors=Number(values.projectors) as 1|4|16
assert([1,4,16].includes(projectors))
const id=values.variant+'-'+owners+'-'+projectors+'-'+rate+'-'+Date.now()
const space:Space={tenant:'synthetic',env:'local',ns:'bench.example/test',branch:'main',variant:'control',
  order:owners===1?'strict':'vector',owners:Array.from({length:owners},(_,i)=>'writer-'+i)}
const dir=await mkdtemp(join(tmpdir(),'dotdo-measure-'))
const root=join(dir,'archive')
const token=crypto.randomUUID()
const auth={actor:'writer',session:'bench',hash:sha256(token),scopes:[space],write:true,operate:true}
const git=(path:string)=>execFileSync('git',['-C',path,'rev-parse','HEAD'],{cwd:import.meta.dirname,encoding:'utf8'}).trim()
const source=values.frozen ? readFileSync(0,'utf8') : await bundleWorker(true)
if (values.frozen) assert.equal(sha256(source),values.frozen)
const revision={dotdo:git('../../..'),primitives:git('../../../../primitives.org.ai'),
  bundle:sha256(source),driver:sha256(await readFile(join(import.meta.dirname,'driver.ts'),'utf8'))}
const dev=await local(dir,{projectors,intake:values.variant==='checkpoint'?'checkpoint':'scan',spaces:[space],principals:[auth],expires:Date.now()+600000},0,false,source)
const counts={attempts:0,bytes:0,errors:0,peakClientRSS:0}
const client=connect(dev.url,token,async (url,init)=>{
  counts.attempts++
  counts.bytes+=Buffer.byteLength(String(init?.body||''))
  counts.peakClientRSS=Math.max(counts.peakClientRSS,process.memoryUsage.rss())
  const response=await fetch(url,init)
  if (!response.ok) counts.errors++
  return response
})
async function archive() {
  const files=(await readdir(root)).filter(x=>x.endsWith('.ndjson'))
  return Promise.all(files.map(async key=>({key,bytes:await readFile(join(root,key))})))
}
async function storage() {
  const bytes:Record<string,number>={}
  for (const file of await readdir(dir,{recursive:true,withFileTypes:true})) {
    if (!file.isFile()) continue
    const path=join(file.parentPath,file.name)
    const kind=path.slice(dir.length+1).split('/')[0]
    bytes[kind]=(bytes[kind]||0)+(await stat(path)).size
  }
  return bytes
}
try {
  const publications:import('../src/projection/model.ts').ProjectionMeter[]=[]
  const trial=await runTrial({id,space,client,rate,seconds,intervalMs,archive,projectors,sync:async options=>{
    const {pin,meter}=await client.measureSync(space,options)
    assert(meter.complete && meter.dispatches===meter.partitions.length)
    publications.push(meter)
    return pin
  }})
  const data={...trial,revision,publications,counts,storage:await storage()}
  const file=join(tmpdir(),'dotdo-'+id+'.json.gz')
  await writeFile(file,gzipSync(JSON.stringify(data)),{flag:'wx',mode:0o600})
  console.log(JSON.stringify({file,id,revision,workload:trial.workloadHash,offered:trial.offered,verified:trial.verified,pass:trial.pass,
    exact:trial.exact,p99Ms:trial.p99Ms,pending:trial.oldestPendingMs,verifiedPerSecond:trial.ratesIncludingVerification.verified,
    failures:trial.failures.slice(0,3),counts,storage:data.storage}))
  if (!trial.pass) process.exitCode=1
} finally {
  await dev.close()
  await rm(dir,{recursive:true,force:true})
}
