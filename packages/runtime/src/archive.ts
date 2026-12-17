import {createHash} from 'node:crypto'
import {constants,linkSync,lstatSync,unlinkSync} from 'node:fs'
import {mkdir,open,readdir} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {Response,type Request} from 'miniflare'
import {decode} from './decode.ts'
import {checkedSize,maxBytes,maxFiles,readFlags,sameFile} from './archive-inventory.ts'
import {batchKey as batch,inventoryHost,pinRoot,sameRoot,type Root} from './archive-lanes.ts'
import {archiveError,type ArchiveOptions} from './archive-stats.ts'
export type {ArchiveOptions,ArchiveScan,ArchiveStats} from './archive-stats.ts'

const digest=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex')+'.ndjson'

async function verified(root:Root,key:string,sync=false) {
  sameRoot(root)
  const path=join(root.dir,key)
  const fd=await open(path,readFlags)
  try {
    sameRoot(root)
    const stamp=await fd.stat({bigint:true})
    const bytes=Buffer.allocUnsafe(checkedSize(stamp))
    for (let pos=0;pos<bytes.length;) {
      const {bytesRead}=await fd.read(bytes,pos,bytes.length-pos,pos)
      if (!bytesRead) throw Error('changed')
      pos+=bytesRead
    }
    if (sync) await fd.sync()
    sameRoot(root)
    if (digest(bytes)!==key || !sameFile(stamp,lstatSync(path,{bigint:true}))) throw Error('corrupt')
    return bytes
  } finally {await fd.close()}
}

async function publish(root:Root,body:Buffer) {
  const {dir}=root
  const key=digest(body)
  const temp=join(dir,'.'+crypto.randomUUID()+'.tmp')
  sameRoot(root)
  const fd=await open(temp,'wx',0o600)
  let existing=false
  try {
    try {
      sameRoot(root)
      await fd.writeFile(body)
      await fd.sync()
    } finally {await fd.close()}
    // Atomic no-replace publication. Refuse a changed directory before
    // either linking or unlinking. A stray private .tmp is never published.
    sameRoot(root)
    try {linkSync(temp,join(dir,key))}
    catch(e) {
      if ((e as NodeJS.ErrnoException).code!=='EEXIST') throw e
      existing=true
    }
  } finally {sameRoot(root);unlinkSync(temp)}
  const folder=await open(dir,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW)
  try {
    const stamp=await folder.stat({bigint:true})
    if(stamp.ino!==root.ino || stamp.dev!==root.dev || stamp.birthtimeNs!==root.birth) throw Error('changed')
    await folder.sync()
  } finally {await folder.close()}
  if (!(await verified(root,key,existing)).equals(body)) throw Error('collision')
  return key
}

// A local service binding only. No network file server or request-controlled
// paths. Shutdown rejects new calls and joins active work before releasing FDs.
export async function archive(dir:string,options:ArchiveOptions={}) {
  dir=resolve(dir)
  await mkdir(dir,{recursive:true,mode:0o700})
  const root=pinRoot(dir)
  const inventory=inventoryHost(root,options)
  const active=new Set<Promise<Response>>()
  let closing:Promise<void>|undefined
  async function operation(path:string,request:Request) {
    if (path==='/batches' && request.method==='POST') {
      const body=Buffer.from(await request.arrayBuffer())
      if (body.length>maxBytes) throw Error('archive_budget')
      if (body.at(-1)!==10) return new Response('missing delimiter',{status:409})
      const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(body)
      decode(text,false)
      return Response.json({key:await publish(root,body)})
    }
    if (path==='/read' && request.method==='POST') {
      const names=await request.json() as string[]
      if (!Array.isArray(names) || !names.length || names.length>32 ||
          names.some(key=>typeof key!=='string' || !batch.test(key))) return new Response(null,{status:400})
      const buffers:Buffer[]=[]
      let bytes=0
      for (const key of names) {
        const content=await verified(root,key)
        if ((bytes+=content.length)>maxBytes) throw Error('archive_budget')
        if (content.at(-1)!==10) return new Response('missing delimiter',{status:409})
        buffers.push(content)
      }
      return new Response(new Uint8Array(Buffer.concat(buffers)))
    }
    if (path==='/batches' && request.method==='GET') {
      const files=(await readdir(dir)).filter(name=>batch.test(name)).sort()
      if (files.length>maxFiles) throw Error('archive_budget')
      return Response.json(files)
    }
    const key=path.slice(1)
    if (request.method==='GET' && batch.test(key))
      return new Response(new Uint8Array(await verified(root,key)))
    return new Response(null,{status:404})
  }
  async function serve(request:Request) {
    const path=new URL(request.url).pathname
    try {
      if(path==='/inventory' && request.method==='GET') return Response.json(await inventory.verify(request.signal))
      sameRoot(root)
      const response=await operation(path,request)
      sameRoot(root)
      return response
    } catch(error) {
      const label=archiveError(error)
      return new Response(label,{status:label==='archive_budget'?413:label==='corrupt'?409:503})
    }
  }
  function call(request:Request) {
    if(closing) return Promise.resolve(new Response('archive_unavailable',{status:503}))
    const task=serve(request)
    active.add(task)
    const remove=()=>{active.delete(task)}
    void task.then(remove,remove)
    return task
  }
  async function shutdown() {
    inventory.cancel()
    await Promise.allSettled([...active])
    await inventory.release()
  }
  const close=()=>closing??=Promise.resolve().then(shutdown)
  return Object.assign(call,{close,archiveStats:inventory.snapshot})
}
