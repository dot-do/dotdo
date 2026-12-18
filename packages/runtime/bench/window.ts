import assert from 'node:assert/strict'
import {mkdtemp,readFile,readdir,rm,writeFile,stat,statfs} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {existsSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {parseArgs} from 'node:util'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {sha256} from 'digital-objects/durable-contract'
import {runTrial} from './sustained.ts'
import {bundleWorker,local,type ArchiveScan} from '../src/local.ts'
import {fingerprint,laneVariant} from './archive-profile.ts'
import {connect} from '../src/client.ts'
import {summarizeTrial} from '../src/telemetry-model.ts'
import type {Space} from '../src/definition.ts'

const {values}=parseArgs({options:{
  seconds:{type:'string',default:'12'},rate:{type:'string',default:'2'},
  intake:{type:'string',default:'checkpoint'},projectors:{type:'string',default:'1'},
  owners:{type:'string',default:'1'},interval:{type:'string',default:'1000'},
  shards:{type:'string',default:'16'},session:{type:'boolean',default:false},
  coalesce:{type:'string'},
  'archive-mode':{type:'string'},'archive-lanes':{type:'string'},paired:{type:'boolean',default:false},
  diagnostics:{type:'boolean',default:false},frozen:{type:'string'},receipt:{type:'boolean',default:false},journal:{type:'boolean',default:false},overlap:{type:'boolean',default:false},
  campaign:{type:'string',default:'local-20261217-window1'}
}})
const rate=Number(values.rate),seconds=Number(values.seconds)
const owners=Number(values.owners),projectors=Number(values.projectors) as 1|4|16
const intervalMs=Number(values.interval)
const intake=values.intake as 'checkpoint'|'scan'
const campaignId=values.campaign!
assert(!values.paired || (values.frozen && /^receipt-[0-9]{13}$/.test(campaignId)),'invalid paired trial')
assert([1,4,16].includes(projectors) && [1,10,100].includes(owners))
assert(['scan','checkpoint'].includes(intake) && /^[A-Za-z0-9-]{1,60}$/.test(campaignId))
const ramp=[1,2,5,10,20,50,100,200,500,1000]
assert(ramp.includes(rate) && Number.isInteger(seconds) && seconds>=6 && seconds<=3600)
assert(rate*seconds<=100_000 && (seconds<=180 || (owners===1 && projectors===1 && intervalMs>=500)))
const volume=await statfs(tmpdir())
assert(volume.bavail*volume.bsize>8*1024**3,'insufficient local test space')
const shards=Number(values.shards) as 1|16
const readSession=values.session
assert(shards===16 || (shards===1 && projectors===1))
const {receipt,journal,overlap}=values
assert(values.coalesce===undefined || receipt && ['0','20'].includes(values.coalesce),'--coalesce requires --receipt and 0 or 20')
const coalesceMs=values.coalesce===undefined ? undefined : Number(values.coalesce)
assert(!journal || (intake==='checkpoint' && intervalMs<=1000),'journal sweep cadence')
const archiveMode=values['archive-mode'],laneCount=values['archive-lanes']
const lanes=laneCount==='4'?4:laneCount==='2'?2:1
const variant=intake+(shards===1?'-one':'')+(readSession?'-session':'')+
  (receipt?'-receipt':'')+(journal?'-journal':'')+(overlap?'-overlap':'')+
  (coalesceMs===undefined?'':'-coalesce'+coalesceMs)+(archiveMode?'-lanes'+lanes:'')
if(archiveMode!==undefined) {
  assert((archiveMode==='lanes' || archiveMode==='lanes-only' || archiveMode==='lanes4') && laneCount===String(lanes) &&
    process.env.DOTDO_ARCHIVE_LANES===laneCount && process.env.DOTDO_ARCHIVE_HANDLES==='8192' &&
    owners===1 && projectors===1 && intervalMs===1000 && [1,2].includes(rate) &&
    [30,120,3600].includes(seconds) && variant===laneVariant(archiveMode,lanes),'invalid archive trial')
} else assert(laneCount===undefined && (process.env.DOTDO_ARCHIVE_LANES??'1')==='1','unlabelled archive mode')
const id=[variant,owners,projectors,rate,seconds,Date.now()].join('-')
const dir=await mkdtemp(join(tmpdir(),'dotdo-window-'+id+'-'))
const root=join(dir,'state')
const archiveDir=join(root,'archive')
const evidencePath=join(dir,'evidence.sqlite')
const token=crypto.randomUUID()
const space:Space={tenant:'synthetic',env:'local',ns:'bench.example/test',branch:'main',variant:'control',
  order:owners===1?'strict':'vector',owners:Array.from({length:owners},(_,i)=>'writer-'+i)}
const auth={actor:'writer',session:'window',hash:sha256(token),scopes:[space],write:true,operate:true}
const source=values.frozen ? readFileSync(0,'utf8') : await bundleWorker(true)
if(values.frozen) assert.equal(sha256(source),values.frozen,'changed bundle')
const git=(path:string)=>{
  const root=resolve(import.meta.dirname,path)
  const revision=existsSync(join(root,'.git')) ?
    execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim() :
    readFileSync(join(root,'.dotdo-archive-revision'),'utf8').trim()
  assert(/^[a-f0-9]{40}$/.test(revision),'unidentified source archive')
  return revision
}
const dotdo=git('../../..'),primitives=git('../../../../primitives.org.ai'),bundle=sha256(source)
const hashes:Record<string,string>=archiveMode ? fingerprint() : {
  driver:sha256(await readFile(join(import.meta.dirname,'driver.ts'),'utf8')),
  sustained:sha256(await readFile(join(import.meta.dirname,'sustained.ts'),'utf8'))}
const revision={dotdo,primitives,bundle,...hashes,
  ...(archiveMode && {archiveMode,archiveLanes:String(lanes),archiveHandles:'8192',
    archiveBinding:sha256(JSON.stringify([archiveMode,variant,lanes,8192,dotdo,primitives,bundle,
      ...Object.keys(hashes).sort().map(k=>[k,hashes[k]])]))}),
  ...(values.diagnostics && {stallWitness:sha256(await readFile(join(import.meta.dirname,'stall-witness.ts'),'utf8'))})}
console.log(dir,revision)
// One scan per managed publication, plus at most one repair rescan. A third
// sample is an overflow witness and invalidates the trial in the referee.
const scans:ArchiveScan[]=[]
const dev=await local(root,{intake,projectors,shards,overlap,transport:journal?'journal':'full',spaces:[space],principals:[auth],expires:Date.now()+(seconds+900)*1000},0,true,source,
  archiveMode ? {archiveLanes:lanes,archiveDiagnostics:true,onArchiveScan:(scan:ArchiveScan)=>{
    if(scans.length<3) scans.push(scan)
  }} : undefined)
const http={requests:0,bytes:0,denials:0,applicationErrors:0}
const client=connect(dev.url,token,async(url,init)=>{
  http.requests++
  http.bytes+=Buffer.byteLength(String(init?.body??''))
  const res=await fetch(url,init)
  if (res.status===403) http.denials++
  else if (!res.ok) http.applicationErrors++
  return res
})
async function inventory() {
  const bytes:Record<string,number>={}
  for (const f of await readdir(root,{recursive:true,withFileTypes:true})) {
    if (!f.isFile()) continue
    const path=join(f.parentPath,f.name)
    const kind=path.slice(root.length+1).split('/')[0]
    bytes[kind]=(bytes[kind]||0)+(await stat(path)).size
  }
  return bytes
}
const archive={
  list:async()=>(await readdir(archiveDir)).filter(k=>k.endsWith('.ndjson')),
  read:async(key:string)=>{assert(/^[a-f0-9]{64}\.ndjson$/.test(key));return readFile(join(archiveDir,key))}
}
const metrics=async()=>{
  const samples=[]
  for (const key of space.owners) samples.push(await client.telemetry(space,key))
  return samples
}
let next=Date.now()+60000
async function measure() {
  const before=await metrics()
  const result=await runTrial({campaignId,variant,diagnostics:values.diagnostics,readSession,receipt,coalesceMs,journal,id,rate,seconds,intervalMs,space,projectors,
    ...(archiveMode && {inventory:{take:()=>scans.splice(0),stats:()=>dev.archiveStats()}}),
    ramp,client,archive,revision,recoveryHours:24,evidencePath,guard({offered,calls,archiveBytes}) {
      if (Date.now()>=next) {
        console.log(new Date().toISOString(),{offered,calls,archiveBytes})
        next=Date.now()+60000
      }
    }})
  const after=await metrics()
  const sql=summarizeTrial(before,after)
  const hash=createHash('sha256')
  for await (const chunk of (await import('node:fs')).createReadStream(evidencePath)) hash.update(chunk)
  const proof={...result,evidencePath:'evidence.sqlite',sha256:hash.digest('hex'),sql,http,storage:await inventory(),
    environment:'Miniflare and local fsync archive, local evidence DB. No hosted bill or capacity estimate.'}
  return proof
}
// A failed host close, state removal or final snapshot leaves no result to
// admit. The pair launcher also waits for normal process exit before sealing.
const result=await measure().finally(async()=>{
  await dev.close()
  await rm(root,{force:true,recursive:true})
})
if(result.inventory) {
  assert.deepEqual(dev.archiveStats(),result.inventory.stats,'archive activity during teardown')
  assert.equal(scans.length,0,'unattributed archive scan')
}
console.log(JSON.stringify({id,pass:result.pass,verified:result.verified,p99:result.p99Ms,pending:result.oldestPendingMs,
  exact:result.exact,cuts:result.cuts,recovered:result.recoveredUnderLoad,sql:result.sql.complete,failures:result.failures.slice(0,4)}))
if(!result.pass) process.exitCode=1
await writeFile(join(dir,values.paired?'result.pending':'result.json'),JSON.stringify(result,null,2)+'\n',
  {mode:0o600,flag:'wx',flush:true})
