// Standalone local-only screen. Never run as part of the ordinary test suite.
import assert from 'node:assert/strict'
import {mkdtemp,readFile,rename,rm,stat,utimes,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as pause} from 'node:timers/promises'
import {Request} from 'miniflare'
import {canonical,sha256} from 'digital-objects/durable-contract'
import {archive} from '../src/archive.ts'
import {threadedArchive} from './archive-thread.ts'
import {next,source} from './projection/fixtures.ts'

const count=3000,handles=3072,period=10,pairs=10
type Archive=Awaited<ReturnType<typeof archive>>
type Service=(request:Request)=>ReturnType<Archive>
const get=(service:Service)=>service(new Request('https://archive.local/inventory'))

// Measure the full response including JSON consumption. Keep absolute timer
// deadlines and count every overdue tick, including one masked by the reply.
async function measure(service:Service,expected:string[]) {
  const late:number[]=[]
  const cpu=process.cpuUsage()
  const start=performance.now()
  let due=start+period,end=Infinity,done!:()=>void
  const observed=new Promise<void>(resolve=>{done=resolve})
  let timer:NodeJS.Timeout
  function schedule() {
    timer=setTimeout(()=>{
      const at=performance.now()
      while(due<=at && due<=end) {
        late.push(at-due)
        due+=period
      }
      if(due<=end) schedule()
      else done()
    },Math.max(1,Math.ceil(due-performance.now())))
  }
  schedule()
  let keys:unknown
  try {
    const response=await get(service)
    assert.equal(response.status,200)
    keys=await response.json()
  } finally {
    end=performance.now()
    if(due>end) {
      clearTimeout(timer!)
      done()
    }
  }
  const {user,system}=process.cpuUsage(cpu)
  await observed
  assert.deepEqual(keys,expected)
  assert.equal(late.length,Math.floor((end-start)/period))
  return {wall:end-start,cpu:(user+system)/1000,late}
}
type Trial=Awaited<ReturnType<typeof measure>>
function summarize(samples:Trial[]) {
  const median=(values:number[])=>{
    const sorted=values.sort((a,b)=>a-b)
    return (sorted[Math.floor((sorted.length-1)/2)]+sorted[Math.floor(sorted.length/2)])/2
  }
  const late=samples.flatMap(s=>s.late).sort((a,b)=>a-b)
  assert(late.length>=20)
  return {medianWallMs:median(samples.map(s=>s.wall)),medianCpuMs:median(samples.map(s=>s.cpu)),
    ticks:late.length,p95LateMs:late[Math.ceil(.95*late.length)-1],maxLateMs:late.at(-1)!,
    missed:late.filter(n=>n>=period).length}
}

async function screen() {
  const dir=await mkdtemp(join(tmpdir(),'archive-thread-screen-'))
  try {
    const keys:string[]=[]
    let bytes=0,head=source('bench')
    for(let i=0;i<count;i++) {
      head=next(head,{id:String(i),content:'x'.repeat(448)})
      const raw=canonical(head)+'\n'
      const key=sha256(raw)+'.ndjson'
      keys.push(key)
      bytes+=Buffer.byteLength(raw)
      await writeFile(join(dir,key),raw,{mode:0o600,flag:'wx'})
      if(i%100===99) await pause(3)
    }
    keys.sort()
    process.env.DOTDO_ARCHIVE_HANDLES=String(handles)
    const inline=await archive(dir)
    const worker=await threadedArchive(dir)
    const cold={inline:await measure(inline,keys),worker:await measure(worker,keys)}
    const trials:{inline:Trial,worker:Trial}[]=[]
    for(let i=0;i<pairs;i++) {
      await pause(30)
      trials.push(i%2
        ?{worker:await measure(worker,keys),inline:await measure(inline,keys)}
        :{inline:await measure(inline,keys),worker:await measure(worker,keys)})
    }
    const control=summarize(trials.map(s=>s.inline))
    const threaded=summarize(trials.map(s=>s.worker))

    // Validation stays outside timings. Mutate only this fresh fixture.
    const path=join(dir,keys[0])
    const original=await readFile(path,'utf8'),before=await stat(path)
    const corrupt=original.replace('xxx','xxy')
    assert.notEqual(corrupt,original)
    assert.equal(Buffer.byteLength(corrupt),Buffer.byteLength(original))
    const cases:string[]=[]
    for(const file of [path,join(dir,'replacement')]) {
      await writeFile(file,corrupt)
      await utimes(file,before.atime,before.mtime)
      if(file!==path) await rename(file,path)
      for(const service of [inline,worker]) assert.equal((await get(service)).status,409)
      await writeFile(path,original)
      for(const service of [inline,worker]) assert.deepEqual(await (await get(service)).json(),keys)
      cases.push(file===path?'backdated in-place edit':'backdated replacement')
    }
    await rename(path,join(dir,'held'))
    for(const service of [inline,worker]) assert.deepEqual(await (await get(service)).json(),keys.slice(1))
    cases.push('disappearance visible')
    const promising=threaded.p95LateMs<=.75*control.p95LateMs &&
      threaded.medianWallMs<=1.25*control.medianWallMs && threaded.medianCpuMs<=1.25*control.medianCpuMs
    const result={node:process.version,os:process.platform,arch:process.arch,count,handles,period,pairs,bytes,
      inventorySHA256:sha256(keys.join('\n')+'\n'),cases,cold,control,threaded,promising,trials}
    console.log(JSON.stringify(result,(_k,v)=>typeof v==='number'?+v.toFixed(4):v))
  } finally {await rm(dir,{recursive:true,force:true})}
}

if(import.meta.main) {
  assert(process.argv.length===3 && process.argv[2]==='--local','node test/archive-thread-screen.ts --local')
  await screen()
}
