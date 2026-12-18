// Run with DOTDO_ARCHIVE_HANDLES=8192 node bench/archive.ts. Local inventory only, no Worker or cloud calls.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Request,Response} from 'miniflare'
import {canonical} from 'digital-objects/durable-contract'
import {archive} from '../src/archive.ts'
import {next,source} from '../test/projection/fixtures.ts'

const key=(bytes:string|Buffer)=>createHash('sha256').update(bytes).digest('hex')+'.ndjson'

// Freeze the baseline GET /inventory path, including discovery and response encoding.
async function original(dir:string) {
  const files=(await readdir(dir,{withFileTypes:true})).filter(f=>f.isFile() &&
    /^[a-f0-9]{64}\.ndjson$/.test(f.name)).map(f=>f.name).sort()
  if (files.length>8192) return new Response('archive_budget',{status:413})
  for (let i=0;i<files.length;i+=12) {
    const valid=await Promise.all(files.slice(i,i+12).map(async name=>
      key(await readFile(join(dir,name)))===name))
    if (valid.includes(false)) return new Response('corrupt',{status:409})
  }
  return Response.json(files)
}

async function screen(count:number) {
  const dir=await mkdtemp(join(tmpdir(),'archive-screen-'))
  try {
    const service=await archive(dir)
    let head=source('screen')
    let bytes=0
    const expected:string[]=[]
    for (let i=0;i<count;i++) {
      head=next(head,{id:String(i),content:'x'.repeat(256)})
      const body=canonical(head)+'\n'
      const name=key(body)
      bytes+=Buffer.byteLength(body)
      expected.push(name)
      await writeFile(join(dir,name),body,{flag:'wx',mode:0o600})
    }
    expected.sort()
    const run=async (candidate:boolean)=>{
      const request=new Request('https://archive.local/inventory')
      const start=performance.now()
      const before=process.cpuUsage()
      const reply=await (candidate? service(request):original(dir))
      assert.equal(reply.status,200)
      const files=await reply.json()
      const {user,system}=process.cpuUsage(before)
      const wall=performance.now()-start
      assert.deepEqual(files,expected)
      return {wallMs:+wall.toFixed(2),cpuMs:(user+system)/1000}
    }
    const cold={candidate:await run(true),control:await run(false)}
    const pairs:(typeof cold)[]=[]
    for (let i=0;i<4;i++) {
      pairs.push(i%2 ? {candidate:await run(true),control:await run(false)} :
        {control:await run(false),candidate:await run(true)})
    }
    function median(values:number[]) {
      const sorted=values.sort((a,b)=>a-b)
      return (sorted[1]+sorted[2])/2
    }
    const medians=(arm:'candidate'|'control')=>({
      wallMs:median(pairs.map(p=>p[arm].wallMs)),cpuMs:median(pairs.map(p=>p[arm].cpuMs))})
    console.log(JSON.stringify({node:process.version,system:process.platform,arch:process.arch,count,bytes,
      handles:Number(process.env.DOTDO_ARCHIVE_HANDLES??0),cold,medians:{control:medians('control'),candidate:medians('candidate')},pairs}))
  } finally {await rm(dir,{recursive:true,force:true})}
}

for (const count of [1024,4096]) await screen(count)
