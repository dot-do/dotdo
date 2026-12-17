import {createHash} from 'node:crypto'
import {isMainThread} from 'node:worker_threads'
import {closeSync,constants,fstatSync,lstatSync,openSync,readSync,type BigIntStats} from 'node:fs'
import {join} from 'node:path'
import {setImmediate} from 'node:timers/promises'

export const maxFiles=8192
export const maxBytes=16<<20
export const readFlags=constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

export function sameFile(a:BigIntStats,b:BigIntStats) {
  return b.isFile() && a.dev===b.dev && a.ino===b.ino && a.size===b.size &&
    a.birthtimeNs===b.birthtimeNs && a.ctimeNs===b.ctimeNs && a.mtimeNs===b.mtimeNs
}

export function checkedSize(file:BigIntStats) {
  if (!file.isFile() || file.size<1n) throw Error('corrupt')
  if (file.size>maxBytes) throw Error('archive_budget')
  return Number(file.size)
}

type Handle={fd:number,stamp:BigIntStats}
// Share the same host ceiling across source and built module instances.
const budgetKey=Symbol.for('dotdo.local.inventory.handles.v1')
const host=globalThis as typeof globalThis & {[budgetKey]?:{retained:number,leased:boolean}}
const budget=host[budgetKey]??={retained:0,leased:false}

export function archiveHandleLimit() {
  const n=Number(process.env.DOTDO_ARCHIVE_HANDLES??0)
  if(!Number.isInteger(n) || n<0 || n>maxFiles) throw Error('invalid_archive_handles')
  return n
}

// The hosting thread owns one lease across both lanes, including while
// workers are shutting down. Worker-local counters only subdivide that grant.
// Existing inline handles count against it and cannot grow during the lease.
export function reserveArchiveHandles(limit:number) {
  if(!isMainThread || budget.leased || !Number.isInteger(limit) || limit<0 || limit>maxFiles) throw Error('archive_unavailable')
  const slots=Math.max(0,limit-budget.retained)
  budget.retained+=slots
  budget.leased=true
  let live=true
  return {slots,release(){
    if(!live) return
    live=false
    budget.retained-=slots
    budget.leased=false
  }}
}

/** Optional reuse of open descriptors, never a cache of file validity.
 * All inventories independently hash all bytes. A second stat pass after
 * hashing catches changes to paths already scanned. New files are discovered
 * by the next cut. There is no persisted cache or trusted local generation.
 */
export class Inventory {
  #handles=new Map<string,Handle>()
  #limit:number
  #timer?:NodeJS.Timeout
  #ceiling:number
  #peak=0
  constructor(shared=false) {
    this.#limit=shared && !isMainThread?0:archiveHandleLimit()
    this.#ceiling=shared?this.#limit:maxFiles
  }

  get peakRetained() { return this.#peak }

  close() {
    clearTimeout(this.#timer)
    this.#timer=undefined
    for(const [key,handle] of this.#handles) this.#remove(key,handle)
  }

  #remove(key:string,handle:Handle) {
    this.#handles.delete(key)
    budget.retained--
    closeSync(handle.fd)
  }

  #open(path:string,key:string,stamp:BigIntStats) {
    const prior=this.#handles.get(key)
    if (prior) {
      if (sameFile(stamp,prior.stamp)) return prior.fd
      this.#remove(key,prior)
    }
    let fd:number
    try { fd=openSync(path,readFlags) }
    catch(e) {
      // Leave headroom on systems with a lower open-file limit.
      if (!this.#handles.size || !['EMFILE','ENFILE'].includes((e as NodeJS.ErrnoException).code??'')) throw e
      this.#limit=Math.floor(this.#handles.size/2)
      for (const [name,handle] of this.#handles) {
        this.#remove(name,handle)
        if (this.#handles.size<=this.#limit) break
      }
      fd=openSync(path,readFlags)
    }
    try {
      if (!sameFile(stamp,fstatSync(fd,{bigint:true}))) throw Error('changed')
      if (stamp.ino && !budget.leased && this.#handles.size<this.#limit && budget.retained<this.#ceiling) {
        this.#handles.set(key,{fd,stamp})
        budget.retained++
        this.#peak=Math.max(this.#peak,this.#handles.size)
      }
      return fd
    } catch(e) { closeSync(fd);throw e }
  }

  #hash(path:string,key:string,buffer:Buffer) {
    const stamp=lstatSync(path,{bigint:true})
    const size=checkedSize(stamp)
    const fd=this.#open(path,key,stamp)
    try {
      const hash=createHash('sha256')
      for (let pos=0;pos<size;) {
        const n=readSync(fd,buffer,0,Math.min(size-pos,buffer.length),pos)
        if (!n) throw Error('changed')
        hash.update(buffer.subarray(0,n))
        pos+=n
      }
      if (hash.digest('hex')+'.ndjson'!==key) throw Error('corrupt')
      return stamp
    } finally {
      if (!this.#handles.has(key)) closeSync(fd)
    }
  }

  async verify(dir:string,files:string[],afterHash?:(bytes:number)=>Promise<void>,check?:()=>void) {
    if (files.length>maxFiles) throw Error('archive_budget')
    const seen=new Set(files)
    for (const [name,handle] of this.#handles) if (!seen.has(name)) this.#remove(name,handle)
    const stamps:BigIntStats[]=[]
    const buffer=Buffer.allocUnsafe(64<<10)
    // Limit synchronous work between turns even on a long directory scan.
    try {
      let bytes=0,total=0
      for (const [i,key] of files.entries()) {
        const stamp=this.#hash(join(dir,key),key,buffer)
        stamps.push(stamp)
        bytes+=Number(stamp.size)
        total+=Number(stamp.size)
        if (i%32===31 || bytes>=1<<20) { await setImmediate();check?.();bytes=0 }
      }
      if(afterHash) await afterHash(total)
      for (const [i,key] of files.entries()) {
        if (!sameFile(stamps[i],lstatSync(join(dir,key),{bigint:true}))) throw Error('changed')
        if (i%64===63) { await setImmediate();check?.() }
      }
    } finally {
      clearTimeout(this.#timer)
      if (this.#handles.size) this.#timer=setTimeout(()=>{
        for (const [key,handle] of this.#handles) this.#remove(key,handle)
      },3000).unref()
    }
  }
}
