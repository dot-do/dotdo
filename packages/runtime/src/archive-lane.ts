import {isAbsolute} from 'node:path'
import {isMainThread,parentPort,workerData} from 'node:worker_threads'
import {archiveError} from './archive-stats.ts'
import {Inventory,maxFiles} from './archive-inventory.ts'
import {batchKey,laneOf,namesDigest,sameRoot,type Root} from './archive-lanes.ts'

if(isMainThread || !parentPort) throw Error('invalid_archive_channel')
const port=parentPort
const {root,index,width}=workerData as {root:Root,index:number,width:2|4}
if(!isAbsolute(root.dir) || (width!==2 && width!==4) ||
  !Number.isInteger(index) || index<0 || index>=width) throw Error('invalid_archive_root')
sameRoot(root)
const inventory=new Inventory()
let prior=0,active=false,release:(()=>void)|undefined

port.on('message',async work=>{
  if(!work || !Number.isSafeInteger(work.id)) throw Error('invalid_archive_message')
  const {id,phase}=work
  if(phase==='stat' && active && release && id===prior) {
    const proceed=release
    release=undefined
    proceed()
    return
  }
  if(phase!=='hash' || active || id!==prior+1) throw Error('invalid_archive_message')
  prior=id
  active=true
  const keys:string[]=work.keys
  let hashing=true,bytes=0
  try {
    sameRoot(root)
    if(!Array.isArray(keys) || keys.length>maxFiles) throw Error('archive_budget')
    for(const [i,key] of keys.entries())
      if(typeof key!=='string' || !batchKey.test(key) || laneOf(key,width)!==index || (i>0 && key<=keys[i-1]))
        throw Error('invalid_archive_key')
    const digest=namesDigest(keys)
    await inventory.verify(root.dir,keys,async total=>{
      bytes=total
      sameRoot(root)
      await new Promise<void>(resolve=>{
        release=resolve
        port.postMessage([id,'hash',keys.length,digest,bytes])
      })
      hashing=false
      sameRoot(root)
    })
    sameRoot(root)
    port.postMessage([id,'stat',keys.length,digest,bytes])
  } catch(error) {
    port.postMessage([id,hashing?'hash':'stat',archiveError(error)])
  } finally {
    active=false
    release=undefined
  }
})
