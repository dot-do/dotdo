import {lstatSync,opendirSync} from 'node:fs'
import {isAbsolute} from 'node:path'
import {isMainThread,parentPort,workerData} from 'node:worker_threads'
import {Inventory,maxFiles} from '../src/archive-inventory.ts'
import type {ArchiveRoot} from './archive-thread.ts'

// No URLs, paths or lists of keys cross the per-call boundary. The sole
// authority is the fixed host-supplied directory. Only the local inventory
// implementation opens files, never the writer or the transport.
if(isMainThread || !parentPort) throw Error('missing_archive_channel')
const port=parentPort
const {dir,dev,ino}=workerData as ArchiveRoot
if(!isAbsolute(dir) || typeof dev!=='bigint' || typeof ino!=='bigint')
  throw Error('invalid_archive_root')
const inventory=new Inventory()
const batch=/^[a-f0-9]{64}\.ndjson$/
let sequence=0,active=false

function root() {
  const stat=lstatSync(dir,{bigint:true})
  if(!stat.isDirectory() || stat.dev!==dev || stat.ino!==ino) throw Error('changed')
}

async function scan() {
  root()
  const files:string[]=[]
  const listing=opendirSync(dir)
  try {
    for(let file;(file=listing.readSync());) {
      if(!batch.test(file.name)) continue
      if(files.length>=maxFiles) throw Error('archive_budget')
      files.push(file.name)
    }
  } finally {listing.closeSync()}
  files.sort()
  await inventory.verify(dir,files)
  root()
  return new TextEncoder().encode(JSON.stringify(files)).buffer
}

port.on('message',async id=>{
  if(active || !Number.isSafeInteger(id) || id!==sequence+1) throw Error('invalid_archive_message')
  active=true
  sequence=id
  try {
    const bytes=await scan()
    port.postMessage([id,bytes],[bytes])
  } catch(error) {
    port.postMessage([id,error instanceof Error && error.message==='archive_budget'?'archive_budget':'corrupt'])
  } finally { active=false }
})
