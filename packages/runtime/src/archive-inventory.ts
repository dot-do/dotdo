import {createHash} from 'node:crypto'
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
let retained=0

/** Optional reuse of open descriptors, never a cache of file validity.
 * All inventories independently hash all bytes. A second stat pass after
 * hashing catches changes to paths already scanned. New files are discovered
 * by the next cut. There is no persisted cache or trusted local generation.
 */
export class Inventory {
  #handles=new Map<string,Handle>()
  #limit:number
  #timer?:NodeJS.Timeout
  constructor() {
    const n=Number(process.env.DOTDO_ARCHIVE_HANDLES??0)
    if (!Number.isInteger(n) || n<0 || n>maxFiles) throw Error('invalid_archive_handles')
    this.#limit=n
  }

  #remove(key:string,handle:Handle) {
    this.#handles.delete(key)
    retained--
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
      if (stamp.ino && this.#handles.size<this.#limit && retained<maxFiles) {
        this.#handles.set(key,{fd,stamp})
        retained++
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

  async verify(dir:string,files:string[]) {
    if (files.length>maxFiles) throw Error('archive_budget')
    const seen=new Set(files)
    for (const [name,handle] of this.#handles) if (!seen.has(name)) this.#remove(name,handle)
    const stamps:BigIntStats[]=[]
    const buffer=Buffer.allocUnsafe(64<<10)
    // Limit synchronous work between turns even on a long directory scan.
    try {
      let bytes=0
      for (const [i,key] of files.entries()) {
        const stamp=this.#hash(join(dir,key),key,buffer)
        stamps.push(stamp)
        bytes+=Number(stamp.size)
        if (i%32===31 || bytes>=1<<20) { await setImmediate();bytes=0 }
      }
      for (const [i,key] of files.entries()) {
        if (!sameFile(stamps[i],lstatSync(join(dir,key),{bigint:true}))) throw Error('changed')
        if (i%64===63) await setImmediate()
      }
    } finally {
      clearTimeout(this.#timer)
      if (this.#handles.size) this.#timer=setTimeout(()=>{
        for (const [key,handle] of this.#handles) this.#remove(key,handle)
      },3000).unref()
    }
  }
}
