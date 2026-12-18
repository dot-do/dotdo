import {lstatSync} from 'node:fs'
import {Worker} from 'node:worker_threads'
import {resolve} from 'node:path'
import {Response,type Request} from 'miniflare'
import {archive} from '../src/archive.ts'
import {maxFiles} from '../src/archive-inventory.ts'

export type ArchiveRoot={dir:string,dev:bigint,ino:bigint,handles:string}
type Reply=ArrayBuffer|'corrupt'|'archive_budget'
type Pending={resolve:(result:Reply)=>void,reject:(error:Error)=>void}

// Use one worker per local Node host. The worker owns at most one inventory,
// so switching archive roots cannot multiply the retained descriptor budget.
const url=new URL(import.meta.url.endsWith('.ts')?'./archive-thread-runner.ts':'./archive-thread-runner.js',import.meta.url)
const unavailable=()=>Error('archive_unavailable')
const maxOutstanding=4,deadlineMs=25_000,idleMs=3000

class Scanner {
  readonly worker:Worker
  readonly root:ArchiveRoot
  dead=false
  #sequence=0
  #pending?:Pending

  constructor(root:ArchiveRoot) {
    this.root=root
    // No inherited application preloads, CLI arguments, secrets or bindings.
    const worker=this.worker=new Worker(url,{workerData:root,trackUnmanagedFds:true,
      env:{DOTDO_ARCHIVE_HANDLES:root.handles},execArgv:[]})
    const lost=()=>{
      this.dead=true
      this.#pending?.reject(unavailable())
    }
    worker.on('exit',lost)
    worker.on('error',lost)
    worker.on('messageerror',lost)
    worker.on('message',reply=>{
      if(!this.#pending || !Array.isArray(reply) || reply.length!==2 || reply[0]!==this.#sequence)
        return lost()
      const body=reply[1]
      if(body==='corrupt' || body==='archive_budget' ||
        body instanceof ArrayBuffer && body.byteLength>=2 && body.byteLength<=maxFiles*74+2)
        this.#pending.resolve(body)
      else lost()
    })
  }

  async scan(deadline:number) {
    if(this.dead || this.#pending) throw unavailable()
    this.worker.ref()
    const timer=setTimeout(()=>this.#pending?.reject(unavailable()),Math.max(1,deadline-performance.now()))
    try {
      return await new Promise<Reply>((resolve,reject)=>{
        this.#pending={resolve,reject}
        this.worker.postMessage(++this.#sequence)
      })
    } finally {
      clearTimeout(timer)
      this.#pending=undefined
    }
  }
}

let current:Scanner|undefined,idle:NodeJS.Timeout|undefined
let tail=Promise.resolve(),outstanding=0

async function retire() {
  const previous=current
  if(previous) {
    previous.dead=true
    await previous.worker.terminate()
    current=undefined
  }
}

// Includes worker startup and queueing. No concurrent reads against the same
// inventory, no combining requests, and no successful result on worker loss.
async function run(root:ArchiveRoot,deadline:number) {
  if(performance.now()>=deadline) throw unavailable()
  let reply:Reply
  try {
    if(current?.dead || current?.root!==root) await retire()
    current??=new Scanner(root)
    reply=await current.scan(deadline)
  } catch {
    await retire()
    throw unavailable()
  }
  if(performance.now()>=deadline) throw unavailable()
  if(typeof reply==='string') throw Error(reply)
  return reply
}

function finish() {
  if(--outstanding || !current) return
  current.worker.unref()
  idle=setTimeout(()=>{
    // The next scan must await termination, including unmanaged FD cleanup.
    idle=undefined
    tail=retire().catch(()=>{})
  },idleMs).unref()
}

function threadInventory(dir:string) {
  const stat=lstatSync(dir,{bigint:true})
  if(!stat.isDirectory()) throw Error('invalid_archive_root')
  const root={dir,dev:stat.dev,ino:stat.ino,
    handles:process.env.DOTDO_ARCHIVE_HANDLES??'0'}
  return async()=>{
    if(outstanding>=maxOutstanding) throw unavailable()
    clearTimeout(idle)
    idle=undefined
    outstanding++
    const deadline=performance.now()+deadlineMs
    const result=tail.then(()=>run(root,deadline))
    tail=result.then(finish,finish)
    return result
  }
}

// Experimental service wrapper, reachable only from the isolated comparison.
export async function threadedArchive(dir:string) {
  const service=await archive(dir)
  const scan=threadInventory(resolve(dir))
  return async(request:Request)=>{
    if(request.method!=='GET' || new URL(request.url).pathname!=='/inventory') return service(request)
    try {
      return new Response(await scan(),{headers:{'content-type':'application/json'}})
    } catch(error) {
      if(error instanceof Error && error.message==='archive_unavailable') return new Response('archive_unavailable',{status:503})
      if(error instanceof Error && error.message==='archive_budget') return new Response('archive_budget',{status:413})
      return new Response('corrupt',{status:409})
    }
  }
}
