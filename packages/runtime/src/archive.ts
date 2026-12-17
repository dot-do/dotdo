import {createHash} from 'node:crypto'
import {mkdir, open, readFile, readdir, rename} from 'node:fs/promises'
import {join} from 'node:path'
import {Response, type Request} from 'miniflare'
import {sha256} from 'digital-objects/durable-contract'
import {decode} from './decode.ts'

const checksum=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex')
const batch = /^[a-f0-9]{64}\.ndjson$/

// A local service binding only. No network file server and no user-controlled paths.
export async function archive(dir:string) {
  await mkdir(dir,{recursive:true,mode:0o700})
  return async (request:Request) => {
    const path = new URL(request.url).pathname
    if (path==='/batches' && request.method==='POST') {
      const text = new TextDecoder('utf-8',{fatal:true}).decode(await request.arrayBuffer())
      decode(text,false)
      const key = sha256(text)+'.ndjson'
      const temp = join(dir,'.'+crypto.randomUUID()+'.tmp')
      const fd = await open(temp,'wx',0o600)
      try { await fd.writeFile(text); await fd.sync() } finally { await fd.close() }
      await rename(temp,join(dir,key))
      const folder = await open(dir,'r')
      try { await folder.sync() } finally { await folder.close() }
      return Response.json({key})
    }
    if (path==='/read' && request.method==='POST') {
      const names=await request.json() as string[]
      if (!Array.isArray(names) || !names.length || names.length>32 ||
          names.some(key=>typeof key!=='string' || !batch.test(key))) return new Response(null,{status:400})
      const verified:Buffer[]=[]
      let bytes=0
      for (const key of names) {
        const content=await readFile(join(dir,key))
        if (checksum(content)+'.ndjson'!==key) return new Response('corrupt',{status:409})
        if ((bytes+=content.length)>16<<20) return new Response('archive_budget',{status:413})
        if (content.at(-1)!==10) return new Response('missing delimiter',{status:409})
        verified.push(content)
      }
      return new Response(new Uint8Array(Buffer.concat(verified)))
    }
    if (path==='/inventory' && request.method==='GET') {
      const files=(await readdir(dir,{withFileTypes:true})).filter(f=>f.isFile() && batch.test(f.name)).map(f=>f.name).sort()
      // A local archive has no trusted R2 generation. Re-hash bytes, even for old
      // files. A changed or removed file must invalidate the checkpoint.
      if (files.length>8192) return new Response('archive_budget',{status:413})
      for (let i=0;i<files.length;i+=12) {
        const valid=await Promise.all(files.slice(i,i+12).map(async key=>
          checksum(await readFile(join(dir,key)))+'.ndjson'===key))
        if (valid.includes(false)) return new Response('corrupt',{status:409})
      }
      return Response.json(files)
    }
    if (path==='/batches' && request.method==='GET') {
      const entries = await readdir(dir,{withFileTypes:true})
      return Response.json(entries.filter(f=>f.isFile() && batch.test(f.name)).map(f=>f.name).sort())
    }
    const key = path.slice(1)
    if (request.method==='GET' && batch.test(key)) {
      const bytes = await readFile(join(dir,key))
      if (checksum(bytes)+'.ndjson' !== key) return new Response('corrupt',{status:409})
      return new Response(new Uint8Array(bytes))
    }
    return new Response(null,{status:404})
  }
}
