import {createHash} from 'node:crypto'
import {lstatSync} from 'node:fs'
import {opendir} from 'node:fs/promises'
import {isAbsolute} from 'node:path'
import {isMainThread,Worker} from 'node:worker_threads'
import {archiveStats,beginScan,type ArchiveOptions,type Scan} from './archive-stats.ts'
import {Inventory,archiveHandleLimit,maxBytes,maxFiles,reserveArchiveHandles} from './archive-inventory.ts'

export type Root={dir:string,dev:bigint,ino:bigint,birth:bigint,handles:number}
export const batchKey=/^[a-f0-9]{64}\.ndjson$/
// Callers first validate a lowercase hex key. Each lane takes one contiguous
// range of the leading SHA-256 nibble, so sorting once orders every subset.
export const laneOf=(key:string,width:2|4=2)=>width===2?(key[0]<'8'?0:1):Math.floor(parseInt(key[0],16)/4)
export const namesDigest=(keys:string[])=>createHash('sha256').update(keys.join('\n')).digest('hex')
export function sameRoot(root:Root) {
  const s=lstatSync(root.dir,{bigint:true})
  if (!s.isDirectory() || !s.ino || s.dev!==root.dev || s.ino!==root.ino || s.birthtimeNs!==root.birth)
    throw Error('changed')
}
export function pinRoot(dir:string):Root {
  if(!isAbsolute(dir)) throw Error('invalid_archive_root')
  const stamp=lstatSync(dir,{bigint:true})
  const root={dir,dev:stamp.dev,ino:stamp.ino,birth:stamp.birthtimeNs,handles:archiveHandleLimit()}
  sameRoot(root)
  return root
}
const unavailable=()=>Error('archive_unavailable')
const url=new URL(import.meta.url.endsWith('.ts')?'./archive-lane.ts':'./archive-lane.js',import.meta.url)
const maxOutstanding=4,deadlineMs=25000,idleMs=3000
type Work={id:number,phase:'hash',keys:string[]}|{id:number,phase:'stat'}
type Waiter={accept:(value:unknown)=>void,reject:(error:Error)=>void}

class Lane {
  readonly worker:Worker
  dead=false
  #waiting?:Waiter

  constructor(root:Root,index:number,width:2|4,limit:number) {
    const w=this.worker=new Worker(url,{workerData:{root,index,width},execArgv:[],trackUnmanagedFds:true,
      env:{DOTDO_ARCHIVE_HANDLES:String(limit)}})
    const lost=()=>this.fail()
    w.on('exit',lost)
    w.on('error',lost)
    w.on('messageerror',lost)
    w.on('message',value=>{
      const pending=this.#waiting
      this.#waiting=undefined
      if(!pending) lost()
      else pending.accept(value)
    })
  }

  fail() {
    this.dead=true
    this.#waiting?.reject(unavailable())
    this.#waiting=undefined
  }

  exchange(work:Work,keys:string[],digest:string) {
    return new Promise<number>((resolve,reject)=>{
      if(this.dead || this.#waiting) return reject(unavailable())
      this.worker.ref()
      this.#waiting={reject,accept:value=>{
        if(!Array.isArray(value) || value[0]!==work.id || value[1]!==work.phase)
          return reject(unavailable())
        if(value.length===3 && (value[2]==='archive_budget' || value[2]==='archive_unavailable' || value[2]==='corrupt'))
          return reject(Error(value[2]))
        if(value.length!==5 || value[2]!==keys.length || value[3]!==digest ||
          !Number.isSafeInteger(value[4]) || value[4]<keys.length || value[4]>keys.length*maxBytes)
          return reject(unavailable())
        resolve(value[4])
      }}
      this.worker.postMessage(work)
    })
  }
}

// One host FIFO across directories and exactly one resident worker pool.
// Even a cancelled scan retains its place until all exits have settled.
// No descriptor grant can outlive its workers or overlap a replacement.
let pool:{root:Root,lanes:Lane[],id:number,slots:number,release:()=>void}|undefined
let idle:NodeJS.Timeout|undefined
let tail=Promise.resolve(),outstanding=0

async function retire() {
  const old=pool
  if(!old) return
  for(const lane of old.lanes) lane.fail()
  await Promise.all(old.lanes.map(l=>l.worker.terminate()))
  old.release()
  pool=undefined
}

async function enumerate(root:Root,check:()=>void) {
  sameRoot(root)
  const files:string[]=[]
  const listing=await opendir(root.dir,{bufferSize:128})
  for await(const entry of listing) {
    check()
    if(!batchKey.test(entry.name)) continue
    if(files.length===maxFiles) throw Error('archive_budget')
    files.push(entry.name)
  }
  files.sort()
  if(files.some((k,i)=>i>0 && k===files[i-1])) throw Error('changed')
  sameRoot(root)
  return files
}

async function inlinePass(inline:Inventory,root:Root,files:string[],scan:Scan,check:()=>void) {
  await inline.verify(root.dir,files,async bytes=>{
    check()
    scan.mark('hashMs')
    scan.stats.peakReserved=Math.max(scan.stats.peakReserved,inline.peakRetained)
    scan.work[0]={files:files.length,bytes}
  },check)
  check()
  scan.mark('statMs')
}

async function run(root:Root,inline:Inventory,scan:Scan,signal:AbortSignal,deadline:number) {
  const check=()=>{
    if(signal.aborted) throw signal.reason
    if(performance.now()>=deadline) throw Error('archive_timeout')
  }
  check()
  scan.mark('queueMs')
  const cancel=()=>{ if(pool?.root===root) for(const lane of pool.lanes) lane.fail() }
  signal.addEventListener('abort',cancel,{once:true})
  try {
    const {stats}=scan,width=stats.lanes
    if(pool && (pool.root!==root || pool.lanes.length!==width || pool.lanes.some(l=>l.dead))) await retire()
    check()
    const files=await enumerate(root,check)
    check()
    scan.mark('listMs')
    if(width===1) {
      await inlinePass(inline,root,files,scan,check)
    } else {
      if(!pool) {
        const grant=reserveArchiveHandles(root.handles)
        pool={root,lanes:[],id:0,slots:grant.slots,release:grant.release}
        const base=Math.floor(grant.slots/width),extra=grant.slots%width
        try {
          for(let i=0;i<width;i++) pool.lanes.push(new Lane(root,i,width,base+(i<extra?1:0)))
        } catch { throw unavailable() }
        if(stats.poolStarts>0) stats.poolRestarts++
        stats.poolStarts++
      }
      const {lanes}=pool,id=++pool.id
      stats.peakReserved=Math.max(stats.peakReserved,pool.slots)
      const groups:string[][]=Array.from({length:width},()=>[])
      for(const key of files) groups[laneOf(key,width)].push(key)
      const digests=groups.map(namesDigest)
      const exchange=(phase:'hash'|'stat')=>Promise.all(lanes.map((lane,i)=>
        lane.exchange(phase==='hash'?{id,phase,keys:groups[i]}:{id,phase},groups[i],digests[i])))
      const hashed=await exchange('hash')
      // All lanes must hash the exact assigned subsets of one listing
      // before any lane is allowed to revalidate the first identity.
      check()
      scan.mark('hashMs')
      const checked=await exchange('stat')
      check()
      if(lanes.some((lane,i)=>lane.dead || hashed[i]!==checked[i])) throw unavailable()
      for(let i=0;i<width;i++) scan.work[i]={files:groups[i].length,bytes:hashed[i]}
      scan.mark('statMs')
    }
    sameRoot(root)
    check()
    return files
  } catch(error) {
    if(pool?.root===root) await retire()
    check()
    throw error
  } finally { signal.removeEventListener('abort',cancel) }
}

function finish() {
  if(--outstanding || !pool) return
  for(const lane of pool.lanes) lane.worker.unref()
  idle=setTimeout(()=>{
    idle=undefined
    // A failed termination leaves the dead pool quarantined. The next
    // request must retire it successfully before taking a fresh lease.
    tail=retire().catch(()=>{})
  },idleMs).unref()
}

async function admit(root:Root,inline:Inventory,scan:Scan,signal:AbortSignal) {
  if(signal.aborted) throw Error('archive_cancelled')
  if(outstanding>=maxOutstanding) throw Error('archive_saturated')
  clearTimeout(idle)
  idle=undefined
  scan.stats.peakQueue=Math.max(scan.stats.peakQueue,++outstanding)
  const deadline=scan.startPerfMs+deadlineMs
  const abort=new AbortController()
  let reject!:(error:Error)=>void
  const cancelled=new Promise<never>((_,fail)=>{reject=fail})
  const stop=(error:Error)=>{abort.abort(error);reject(error)}
  const cancel=()=>stop(Error('archive_cancelled'))
  const timer=setTimeout(()=>stop(Error('archive_timeout')),Math.max(1,deadline-performance.now()))
  signal.addEventListener('abort',cancel,{once:true})
  const result=tail.then(()=>run(root,inline,scan,abort.signal,deadline))
  tail=result.then(finish,finish)
  try {return await Promise.race([result,cancelled])}
  finally {
    clearTimeout(timer)
    signal.removeEventListener('abort',cancel)
  }
}

export function inventoryHost(root:Root,options:ArchiveOptions) {
  const selected=String(options.archiveLanes??process.env.DOTDO_ARCHIVE_LANES??'1')
  if(selected!=='1' && selected!=='2' && selected!=='4') throw Error('invalid_archive_lanes')
  const lanes=selected==='1'?1:selected==='2'?2:4
  if(lanes!==1 && !isMainThread) throw Error('invalid_archive_root')
  const stats=archiveStats(lanes,root.handles)
  const inline=new Inventory(true)
  const lifetime=new AbortController()
  const controlled=lanes!==1 || options.archiveDiagnostics || !!options.onArchiveScan
  async function verify(signal?:AbortSignal) {
    const scan=beginScan(stats,options)
    const abort=new AbortController()
    const cancel=()=>abort.abort()
    signal?.addEventListener('abort',cancel,{once:true})
    lifetime.signal.addEventListener('abort',cancel,{once:true})
    let ok=false,error:unknown
    try {
      if(signal?.aborted || lifetime.signal.aborted) throw Error('archive_cancelled')
      let files:string[]
      if(controlled) files=await admit(root,inline,scan,abort.signal)
      else {
        // Preserve the ordinary unqueued inline path without the benchmark deadline.
        const check=()=>{if(abort.signal.aborted) throw Error('archive_cancelled')}
        scan.mark('queueMs')
        files=await enumerate(root,check)
        scan.mark('listMs')
        await inlinePass(inline,root,files,scan,check)
        sameRoot(root)
        check()
      }
      ok=true
      return files
    } catch(e) {
      error=e
      throw e
    } finally {
      signal?.removeEventListener('abort',cancel)
      lifetime.signal.removeEventListener('abort',cancel)
      scan.finish(ok,error)
    }
  }
  async function release() {
    lifetime.abort()
    if(controlled) {
      // Serialized even on cancelled calls, which may still be terminating.
      const done=tail.then(async()=>{
        if(pool?.root!==root) return
        clearTimeout(idle)
        idle=undefined
        await retire()
      })
      tail=done.catch(()=>{})
      await done
    }
    inline.close()
  }
  return {verify,cancel:()=>lifetime.abort(),release,snapshot:()=>structuredClone(stats)}
}
