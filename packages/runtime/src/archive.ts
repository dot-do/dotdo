import {mkdir, open, readFile, readdir, rename} from 'node:fs/promises'
import {join} from 'node:path'
import {Response, type Request} from 'miniflare'
import {sha256} from 'digital-objects/durable-contract'
import {decode} from './decode.ts'

const batch = /^[a-f0-9]{64}\.ndjson$/

// A local service binding only. No network file server and no user-controlled paths.
export async function archive(dir:string) {
  await mkdir(dir,{recursive:true,mode:0o700})
  return async (request:Request) => {
    const path = new URL(request.url).pathname
    if (path==='/batches' && request.method==='POST') {
      const text = await request.text()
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
    if (path==='/batches' && request.method==='GET') {
      const entries = await readdir(dir,{withFileTypes:true})
      return Response.json(entries.filter(f=>f.isFile() && batch.test(f.name)).map(f=>f.name).sort())
    }
    const key = path.slice(1)
    if (request.method==='GET' && batch.test(key)) {
      const text = await readFile(join(dir,key),'utf8')
      if (sha256(text)+'.ndjson' !== key) return new Response('corrupt',{status:409})
      return new Response(text)
    }
    return new Response(null,{status:404})
  }
}
