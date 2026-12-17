import {createHash} from 'node:crypto'
import {linkSync,lstatSync,unlinkSync} from 'node:fs'
import {mkdir,open,readdir} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {Response, type Request} from 'miniflare'
import {decode} from './decode.ts'
import {checkedSize,Inventory,maxBytes,maxFiles,readFlags,sameFile} from './archive-inventory.ts'

const digest=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex')+'.ndjson'
const batch=/^[a-f0-9]{64}\.ndjson$/

async function verified(dir:string,key:string,sync=false) {
  const path=join(dir,key)
  const fd=await open(path,readFlags)
  try {
    const stamp=await fd.stat({bigint:true})
    const bytes=Buffer.allocUnsafe(checkedSize(stamp))
    for (let pos=0;pos<bytes.length;) {
      const {bytesRead}=await fd.read(bytes,pos,bytes.length-pos,pos)
      if (!bytesRead) throw Error('changed')
      pos+=bytesRead
    }
    if (sync) await fd.sync()
    if (digest(bytes)!==key || !sameFile(stamp,lstatSync(path,{bigint:true}))) throw Error('corrupt')
    return bytes
  } finally {await fd.close()}
}

async function publish(dir:string,body:Buffer) {
  const key=digest(body)
  const temp=join(dir,'.'+crypto.randomUUID()+'.tmp')
  const fd=await open(temp,'wx',0o600)
  let existing=false
  try {
    try {await fd.writeFile(body);await fd.sync()} finally {await fd.close()}
    // Atomic no-replace publication. A retry may encounter the exact bytes,
    // never repair a conflicting or tampered path by silently replacing it.
    try {linkSync(temp,join(dir,key))}
    catch(e) {
      if ((e as NodeJS.ErrnoException).code!=='EEXIST') throw e
      existing=true
    }
  } finally {unlinkSync(temp)}
  const folder=await open(dir,'r')
  try {await folder.sync()} finally {await folder.close()}
  if (!(await verified(dir,key,existing)).equals(body)) throw Error('collision')
  return key
}

// A local service binding only. No network file server and no user-controlled paths.
export async function archive(dir:string) {
  dir=resolve(dir)
  await mkdir(dir,{recursive:true,mode:0o700})
  const inventory=new Inventory()
  return async (request:Request) => {
    const path=new URL(request.url).pathname
    try {
      if (path==='/batches' && request.method==='POST') {
        const body=Buffer.from(await request.arrayBuffer())
        if (body.length>maxBytes) throw Error('archive_budget')
        if (body.at(-1)!==10) return new Response('missing delimiter',{status:409})
        const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(body)
        decode(text,false)
        return Response.json({key:await publish(dir,body)})
      }
      if (path==='/read' && request.method==='POST') {
        const names=await request.json() as string[]
        if (!Array.isArray(names) || !names.length || names.length>32 ||
            names.some(key=>typeof key!=='string' || !batch.test(key))) return new Response(null,{status:400})
        const buffers:Buffer[]=[]
        let bytes=0
        for (const key of names) {
          const content=await verified(dir,key)
          if ((bytes+=content.length)>maxBytes) throw Error('archive_budget')
          if (content.at(-1)!==10) return new Response('missing delimiter',{status:409})
          buffers.push(content)
        }
        return new Response(new Uint8Array(Buffer.concat(buffers)))
      }
      if ((path==='/inventory' || path==='/batches') && request.method==='GET') {
        const files=(await readdir(dir)).filter(name=>batch.test(name)).sort()
        if (files.length>maxFiles) throw Error('archive_budget')
        if (path==='/inventory') await inventory.verify(dir,files)
        return Response.json(files)
      }
      const key=path.slice(1)
      if (request.method==='GET' && batch.test(key)) {
        return new Response(new Uint8Array(await verified(dir,key)))
      }
      return new Response(null,{status:404})
    } catch(e) {
      if (e instanceof Error && e.message==='archive_budget') return new Response('archive_budget',{status:413})
      return new Response('corrupt',{status:409})
    }
  }
}
