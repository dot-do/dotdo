#!/usr/bin/env node
import {mkdir,readFile,rename,writeFile} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {parseArgs} from 'node:util'
import {randomBytes} from 'node:crypto'
import {sha256} from 'digital-objects/durable-contract'
import {local} from './local.ts'
import {connect} from './client.ts'
import type {Space} from './definition.ts'

const {values,positionals} = parseArgs({allowPositionals:true,options:{
  dir:{type:'string',default:'.dotdo'},port:{type:'string',default:'8787'},
  definition:{type:'string'},'pause-projection':{type:'boolean'},interval:{type:'string',default:'1000'}
}})
const [cmd] = positionals
const dir = resolve(values.dir!)
const path = join(dir,'dev.json')
const defaults:Space[] = [{tenant:'shop',env:'dev',ns:'prints.example/gallery',branch:'main',variant:'control',
  owners:['posters'],order:'strict'}]
if (cmd==='dev') {
  const spaces:Space[] = values.definition ? (await import(pathToFileURL(resolve(values.definition)).href)).default : defaults
  const port=Number(values.port), interval=Number(values.interval)
  if (!Number.isInteger(port) || port<0 || port>65535 || !Number.isInteger(interval) ||
      interval<100 || interval>60000) throw Error('invalid dev port or interval')
  await mkdir(dir,{recursive:true,mode:0o700})
  const token=randomBytes(32).toString('hex')
  const dev=await local(dir,{spaces,intake:'checkpoint',expires:Date.now()+86400000,
    principals:[{actor:'developer',session:'local',hash:sha256(token),scopes:spaces,write:true,operate:true}]},port)
  const session=path+'.'+process.pid
  await writeFile(session,JSON.stringify({url:dev.url,token,spaces}),{flag:'wx',mode:0o600})
  await rename(session,path)
  const app=connect(dev.url,token)
  let stopping=false
  let timer:NodeJS.Timeout | undefined
  let task:Promise<void> | undefined
  const cycle=async()=>{
    for (const space of spaces) {
      if (stopping) break
      try { await app.sync(space) }
      catch(e) {
        if (!stopping) console.error('Projection pending',space.ns,space.branch,space.variant,String(e))
      }
    }
    if (!stopping) timer=setTimeout(()=>{task=cycle()},interval)
  }
  async function close(){
    if (stopping) return
    stopping=true
    clearTimeout(timer)
    await task
    await dev.close()
  }
  process.on('SIGINT',close)
  process.on('SIGTERM',close)
  if (!values['pause-projection']) task=cycle()
  console.log(JSON.stringify({ready:dev.url,session:path,projection:!values['pause-projection']}))
} else if (cmd==='status' || cmd==='sync') {
  const {url,token,spaces} = JSON.parse(await readFile(path,'utf8')) as {url:string,token:string,spaces:Space[]}
  if (new URL(url).hostname!=='127.0.0.1') throw Error('expected local dev endpoint')
  const app=connect(url,token)
  const result=[]
  for (const space of spaces) {
    if (cmd==='sync') await app.sync(space)
    for (const owner of space.owners) result.push(await app.owner(space,owner).status())
  }
  console.log(JSON.stringify(result,null,2))
} else {
  console.error('Usage: dotdo dev [--definition spaces.ts] [--port 8787] [--pause-projection] | status | sync [--dir .dotdo]')
  process.exitCode=2
}
