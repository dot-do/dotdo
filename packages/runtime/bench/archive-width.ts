// Node 22.23.3, local filesystem only. Run node bench/archive-width.ts [--files 3688].
// --smoke is a small 1/2-lane plumbing check. First scans have fresh host
// handles and workers. The OS cache can already be warm from fixture setup.
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {mkdtemp,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {parseArgs} from 'node:util'
import type {Worker} from 'node:worker_threads'
import {inventoryHost,pinRoot} from '../src/archive-lanes.ts'
import type {ArchiveScan} from '../src/archive-stats.ts'

type Width=1|2|4
type File=[name:string,bytes:number]
const handles=8192
const sha=(data:Uint8Array|string)=>createHash('sha256').update(data).digest('hex')
const sources=()=>Object.fromEntries(['archive-width.ts','../src/archive-inventory.ts','../src/archive-lanes.ts',
  '../src/archive-lane.ts','../src/archive-stats.ts','../test/projection/fixtures.ts']
  .map(file=>[file,sha(readFileSync(join(import.meta.dirname,file)))]))

async function generate(dir:string,count:number) {
  const {canonical}=await import('digital-objects/durable-contract')
  const {source,next,link,dataset}=await import('../test/projection/fixtures.ts')
  const files:File[]=[]
  let head=source('archive-width')
  for(let i=0;i<count;i++) {
    let body=''
    for(let j=0;j<2;j++) {
      head=next(head,{id:'item-'+String(2*i+j).padStart(5,'0'),content:'x'.repeat(332),rels:[link(dataset)]})
      body+=canonical(head)+'\n'
    }
    const name=sha(body)+'.ndjson'
    await writeFile(join(dir,name),body,{flag:'wx',mode:0o600})
    files.push([name,Buffer.byteLength(body)])
  }
  return files.sort(([a],[b])=>a<b?-1:a>b?1:0)
}

// One child per arm isolates retained handles, worker heaps and CPU counters.
// Measure the full verify call. Proof checks and JSON output are outside it.
async function measure(files:File[],width:Width,warm:number) {
  const names=files.map(([name])=>name)
  const bytes=files.reduce((n,[,size])=>n+size,0)
  const expected=Array.from({length:width},()=>({files:0,bytes:0}))
  for(const [name,size] of files) {
    const part=expected[Math.floor(parseInt(name[0],16)*width/16)]
    part.files++
    part.bytes+=size
  }
  const scans:ArchiveScan[]=[],workers:Worker[]=[]
  const host=inventoryHost(pinRoot(process.cwd()),{archiveDiagnostics:true,onArchiveScan:s=>scans.push(s)})
  const launched=(worker:Worker)=>workers.push(worker)
  process.on('worker',launched)
  const samples=[]
  let stats=host.snapshot()
  const initialRssBytes=process.memoryUsage.rss()
  try {
    assert.equal(stats.lanes,width)
    assert.equal(stats.handles,handles)
    for(let ordinal=1;ordinal<=warm+1;ordinal++) {
      const prior=stats
      const start=performance.now()
      const keys=await host.verify()
      const end=performance.now()
      stats=host.snapshot()
      assert.deepEqual(keys,names)
      assert.equal(scans.length,ordinal)
      const scan=scans[ordinal-1]
      assert(scan.ok && scan.ordinal===ordinal && scan.files===files.length && scan.bytes===bytes)
      assert.deepEqual(scan.perLane,expected)
      assert(start<=scan.startPerfMs && scan.endPerfMs<=end && scan.endPerfMs-scan.startPerfMs===scan.elapsedMs &&
        scan.elapsedMs>0 && scan.elapsedMs<25_000)
      assert(stats.completed===ordinal && stats.attempts===ordinal &&
        stats.hashBarriers===ordinal && stats.statBarriers===ordinal)
      const timing={wallMs:end-start,scanMs:scan.elapsedMs,cpuMs:(stats.processCpuMicros-prior.processCpuMicros)/1000,
        queueMs:stats.queueMs-prior.queueMs,listMs:stats.listMs-prior.listMs,
        hashMs:stats.hashMs-prior.hashMs,statMs:stats.statMs-prior.statMs}
      assert(Object.values(timing).every(x=>Number.isFinite(x) && x>=0))
      assert(timing.queueMs+timing.listMs+timing.hashMs+timing.statMs<=timing.scanMs+.001)
      samples.push(timing)
    }
  } finally {
    process.off('worker',launched)
    host.cancel()
    await host.release()
  }
  assert.deepEqual(host.snapshot(),stats)
  assert.equal(workers.length,width===1?0:width)
  assert(workers.every(worker=>worker.threadId===-1))
  const n=warm+1
  assert(stats.peakQueue===1 && stats.poolStarts===(width===1?0:1) && !stats.poolRestarts)
  assert.equal(stats.peakReserved,width===1?files.length:handles,'check descriptor headroom')
  assert(stats.inlineCompleted===(width===1?n:0) && stats.parallelCompleted===(width===1?0:n))
  assert([stats.failures,stats.timeouts,stats.cancelled,stats.rejected,stats.incomplete,stats.empty].every(x=>x===0))
  assert(stats.files===files.length*n && stats.bytes===bytes*n && stats.processCpuMicros>0 && stats.peakRssBytes>0)
  assert.deepEqual(stats.perLane,expected.map(v=>({files:n*v.files,bytes:n*v.bytes})))
  return {width,samples,initialRssBytes,peakRssBytes:stats.peakRssBytes,peakReserved:stats.peakReserved,
    completed:n,hashBarriers:stats.hashBarriers,statBarriers:stats.statBarriers,visits:stats.files,
    bytesRead:stats.bytes,perScan:expected,workers:workers.length,failures:stats.failures}
}

type Run=Awaited<ReturnType<typeof measure>>
type Sample=Run['samples'][number]
const round=(n:number)=>+n.toFixed(4)
function summarize(samples:Sample[]) {
  const fields=Object.keys(samples[0]) as (keyof Sample)[]
  return {n:samples.length,...Object.fromEntries(fields.map(key=>{
    const a=samples.map(s=>s[key]).sort((x,y)=>x-y)
    const rank=(p:number)=>round(a[Math.ceil(p*a.length)-1])
    return [key,{p50:rank(.5),p95:rank(.95)}]
  }))}
}

async function main() {
  const {values:{smoke,files}}=parseArgs({options:{smoke:{type:'boolean',default:false},files:{type:'string'}}})
  const count=Number(files??(smoke?64:3688))
  assert(Number.isInteger(count) && count>0 && count<=handles && (!smoke || files===undefined))
  const warm=smoke?2:20
  const widths:Width[]=smoke?[1,2]:[1,2,4]
  const hashes=sources()
  const dir=await mkdtemp(join(tmpdir(),'dotdo-archive-width-'))
  try {
    const fixture=await generate(dir,count)
    const runs:(Run & {pass:number})[]=[]
    for(let i=0;i<3;i++) {
      const offset=i%widths.length
      for(const width of [...widths.slice(offset),...widths.slice(0,offset)]) {
        const child=spawnSync(process.execPath,[import.meta.filename,'--sample'],{
          cwd:dir,input:JSON.stringify({fixture,width,warm,hashes}),encoding:'utf8',timeout:120_000,
          env:{DOTDO_ARCHIVE_HANDLES:String(handles),DOTDO_ARCHIVE_LANES:String(width),NODE_DISABLE_COMPILE_CACHE:'1'}})
        if(child.error) throw child.error
        if(child.signal!==null || child.status!==0) {
          process.stderr.write(child.stderr.slice(0,2048))
          throw Error('failed inventory width '+width+' pass '+(i+1))
        }
        const run:Run=JSON.parse(child.stdout)
        assert(run.width===width && run.samples.length===warm+1)
        runs.push({pass:i+1,...run})
      }
    }
    assert.deepEqual(sources(),hashes)
    return {schema:1,node:process.version,platform:process.platform,arch:process.arch,smoke,hashes,
      scope:'Local inventoryHost.verify only. First scan in each fresh process, OS cache uncontrolled. CPU and sampled RSS include workers.',
      handles,count,bytes:fixture.reduce((n,[,size])=>n+size,0),namesSha256:sha(fixture.map(([k])=>k).join('\n')),
      quantiles:'nearest rank over warm scans',warmPerPass:warm,
      summary:widths.map(width=>{
        const group=runs.filter(x=>x.width===width)
        return {width,peakRssBytes:Math.max(...group.map(r=>r.peakRssBytes)),
          ...summarize(group.flatMap(r=>r.samples.slice(1)))}
      }),
      runs:runs.map(({samples,...run})=>({...run,cold:samples[0],warm:summarize(samples.slice(1)),
        warmWallMs:samples.slice(1).map(s=>round(s.wallMs))}))}
  } finally {await rm(dir,{recursive:true,force:true})}
}

if(import.meta.main) {
  if(process.argv[2]==='--sample') {
    const {fixture,width,warm,hashes}=JSON.parse(readFileSync(0,'utf8'))
    assert.deepEqual(sources(),hashes)
    assert([1,2,4].includes(width) && [2,20].includes(warm) && fixture.length>0 && fixture.length<=handles)
    console.log(JSON.stringify(await measure(fixture,width,warm)))
  } else console.log(JSON.stringify(await main()))
}
