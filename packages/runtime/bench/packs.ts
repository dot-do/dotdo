// Local experiment only. A pin is the independently trusted SHA of the
// sorted logical member keys. Fixture builders never rewrite a source archive.
import {createHash,randomUUID} from 'node:crypto'
import {closeSync,fstatSync,fsyncSync,linkSync,lstatSync,openSync,readdirSync,readSync,unlinkSync,writeFileSync,type BigIntStats} from 'node:fs'
import {join} from 'node:path'
import {setImmediate} from 'node:timers/promises'
import {checkedSize,maxBytes,maxFiles,readFlags,sameFile} from '../src/archive-inventory.ts'

const digest=(bytes:string|Buffer)=>createHash('sha256').update(bytes).digest('hex')
const memberKey=/^[a-f0-9]{64}\.ndjson$/
const packedKey=/^[a-f0-9]{64}\.pack$/
const temporary=/^\.[a-f0-9-]{36}\.tmp$/
const maxBody=1<<20, maxHeader=16<<10
export type Member={key:string,body:Buffer}
export const pin=(keys:string[])=>digest(JSON.stringify([...keys].sort()))

function check(condition:unknown):asserts condition {
  if(!condition) throw Error('invalid_pack')
}

function member(key:string,body:Buffer) {
  check(memberKey.test(key) && body.length>0 && body.at(-1)===10 && digest(body)+'.ndjson'===key)
}

function load(dir:string,name:string) {
  check(memberKey.test(name)||packedKey.test(name))
  const path=join(dir,name)
  const stamp=lstatSync(path,{bigint:true})
  const size=checkedSize(stamp)
  if(packedKey.test(name)) check(size<=maxBody+maxHeader)
  const fd=openSync(path,readFlags)
  try {
    check(sameFile(stamp,fstatSync(fd,{bigint:true})))
    const bytes=Buffer.allocUnsafe(size)
    for(let i=0;i<size;) {
      const read=readSync(fd,bytes,i,size-i,i)
      check(read>0)
      i+=read
    }
    check(sameFile(stamp,lstatSync(path,{bigint:true})))
    return {bytes,stamp}
  } finally {closeSync(fd)}
}

// Accept a list of original NDJSON members in any order. The length table
// describes non-overlapping adjacent slices. It never contains file paths.
function unpack(name:string,bytes:Buffer) {
  if(memberKey.test(name)) {
    member(name,bytes)
    return [{key:name,body:bytes}]
  }
  check(digest(bytes)+'.pack'===name)
  const end=bytes.indexOf(10)+1
  check(end>0 && end<=maxHeader && bytes.length-end<=maxBody)
  const header=bytes.toString('utf8',0,end)
  const index=JSON.parse(header)
  check(Array.isArray(index) && index.length===2 && index[0]===1 && JSON.stringify(index)+'\n'===header)
  const entries=index[1]
  check(Array.isArray(entries) && entries.length>0 && entries.length<=128)
  const members=new Map<string,Member>()
  let at=end
  for(const entry of entries) {
    check(Array.isArray(entry) && entry.length===2)
    const [key,length]=entry
    check(typeof key==='string' && !members.has(key) && Number.isSafeInteger(length) && length>0 && at+length<=bytes.length)
    const body=bytes.subarray(at,at+length)
    member(key,body)
    members.set(key,{key,body})
    at+=length
  }
  check(at===bytes.length)
  return [...members.values()]
}

// Publish only to a fresh experiment directory. Leave old source files
// alone. A lost response or an interruption can safely retry the same bytes.
export function seal(dir:string,rows:Member[],interrupt?:'synced'|'linked') {
  check(rows.length>0 && rows.length<=128 && new Set(rows.map(m=>m.key)).size===rows.length)
  check(rows.reduce((n,m)=>n+m.body.length,0)<=maxBody)
  for(const {key,body} of rows) member(key,body)
  const header=Buffer.from(JSON.stringify([1,rows.map(m=>[m.key,m.body.length])])+'\n')
  check(header.length<=maxHeader)
  const bytes=Buffer.concat([header,...rows.map(m=>m.body)])
  const name=digest(bytes)+'.pack'
  const tmp=join(dir,'.'+randomUUID()+'.tmp')
  const fd=openSync(tmp,'wx',0o600)
  try {writeFileSync(fd,bytes);fsyncSync(fd)} finally {closeSync(fd)}
  if(interrupt==='synced') throw Error('interrupted')
  try {
    linkSync(tmp,join(dir,name))
  } catch(error) {
    if((error as NodeJS.ErrnoException).code!=='EEXIST') throw error
  }
  if(interrupt==='linked') throw Error('interrupted')
  unlinkSync(tmp)
  const folder=openSync(dir,'r')
  try {fsyncSync(folder)} finally {closeSync(folder)}
  check(load(dir,name).bytes.equals(bytes))
  return name
}

function files(dir:string) {
  const names=readdirSync(dir).filter(name=>!temporary.test(name)).sort()
  check(names.length<=maxFiles)
  return names
}

export class PackedArchive {
  readonly dir:string
  readonly root:string
  #sources=new Map<string,string>()
  constructor(dir:string,root:string) {this.dir=dir;this.root=root}

  async inventory() {
    this.#sources.clear()
    const names=files(this.dir)
    const sources=new Map<string,string>()
    const stamps:BigIntStats[]=[]
    let raw=0,work=0
    for(const name of names) {
      const {bytes,stamp}=load(this.dir,name)
      stamps.push(stamp)
      for(const {key,body} of unpack(name,bytes)) {
        // A crash may leave identical loose and sealed copies. Verify and
        // charge both physical reads, then expose each logical member once.
        raw+=body.length
        sources.set(key,name)
        check(raw<=maxBytes && sources.size<=maxFiles)
      }
      work+=bytes.length
      if(work>=1<<20 || stamps.length%32===0) {await setImmediate();work=0}
    }
    for(const [i,name] of names.entries()) {
      check(sameFile(stamps[i],lstatSync(join(this.dir,name),{bigint:true})))
      if(i%64===63) await setImmediate()
    }
    check(JSON.stringify(names)===JSON.stringify(files(this.dir)))
    const keys=[...sources.keys()].sort()
    check(pin(keys)===this.root)
    this.#sources=sources
    return keys
  }

  read(key:string) {
    const name=this.#sources.get(key)
    check(name && memberKey.test(key))
    const {bytes}=load(this.dir,name)
    const row=unpack(name,bytes).find(member=>member.key===key)
    check(row)
    return {body:row.body,physical:bytes.length}
  }
}
