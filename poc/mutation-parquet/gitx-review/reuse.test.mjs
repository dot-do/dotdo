import assert from 'node:assert/strict'
import test from 'node:test'
import { build } from 'esbuild'
import { resolve, join } from 'node:path'
import { mkdirSync, mkdtempSync, cpSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { open, stage, chunks, repack } from './reuse.mjs'
import { fixture, verify, chunkCheck } from './run.mjs'
import { gitx } from './source.mjs'

async function patchedReader(){
  const cwd=mkdtempSync(join(tmpdir(),'gitx-reader-'))
  const sibling=resolve(import.meta.dirname,'../../../../gitx/src/wire')
  const file=join(cwd,'src/wire/streaming.ts')
  try{
    mkdirSync(join(cwd,'src/wire'),{recursive:true})
    cpSync(join(sibling,'streaming.ts'),file)
    execFileSync('git',['apply',join(import.meta.dirname,'reader.patch')],{cwd})
    const {outputFiles}=await build({stdin:{resolveDir:sibling,contents:readFileSync(file,'utf8'),loader:'ts'},
      bundle:true,write:false,nodePaths:[import.meta.dirname+'/node_modules'],format:'esm',platform:'node'})
    const m=await import('data:text/javascript;base64,'+Buffer.from(outputFiles[0].contents).toString('base64'))
    return m.createStreamingPackReader
  }finally{rmSync(cwd,{recursive:true,force:true})}
}

const reader=await patchedReader()
async function read(data,width){
  const staged=[]
  const writer=reader({onObject:async obj=>{staged.push([obj.offset,obj.sha])}}).getWriter()
  for await(const block of chunks(data,width))await writer.write(block)
  await writer.close()
  return staged
}
const {data,ids}=fixture(2,64)
test('original GitX reader diagnostic and SQLite stage',async()=>{
  const r=await chunkCheck()
  console.log(r)
  assert.equal(r.unpacked,4)
  assert(r.observed.every(o=>o.staged===4))
})
test('patched GitX delivers exact offsets and IDs at every fixed chunk width',async()=>{
  const orig=await gitx.unpackPackfile(data)
  const expected=orig.objects.map(o=>[o.offset,o.sha])
  assert.deepEqual(orig.objects.map(o=>o.sha).sort(),ids)
  for(let n=1;n<=data.length;n++)assert.deepEqual(await read(data,n),expected)
})
for(const [name,input] of [
  ['missing object',data.subarray(0,32)],
  ['truncated trailer',data.subarray(0,-1)],
  ['corrupt trailer',Buffer.from(data).fill(data.at(-1)^1,data.length-1)],
  ['corrupt object',Buffer.from(data).fill(data[20]^1,20,21)],
  ['trailing bytes',Buffer.concat([data,Buffer.from([0])])],
  ['invalid delta',Buffer.from(data).fill(0x60,12,13)],
])test('reject '+name+' and roll back stage',async()=>{
  for(const width of [1,17,data.length]){
    await assert.rejects(read(input,width))
    const db=open()
    try{
      await assert.rejects(stage(db,chunks(input,width)))
      assert.equal(db.prepare('SELECT count(*) AS n FROM objects').get().n,0)
    }finally{db.close()}
  }
})
test('Git validates the reordered 64 KiB blob fixture',async()=>{
  const {data,ids}=fixture(4,65536)
  const db=open()
  try{
    await stage(db,chunks(data,1024))
    for(const native of [true,false])verify(Buffer.concat([...repack(db,{native})]),ids)
    assert.deepEqual((await read(data,8191)).map(o=>o[1]).sort(),ids)
  }finally{db.close()}
})
