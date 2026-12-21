import {build} from 'esbuild'
import {Miniflare} from 'miniflare'
import type {Readable} from 'node:stream'
import {resolve} from 'node:path'
import {archive,type ArchiveOptions} from './archive.ts'
import {validateDefinition,type Definition} from './definition.ts'
export type {ArchiveOptions,ArchiveScan,ArchiveStats} from './archive.ts'

export async function bundleWorker(partitioned=false) {
  const entry=(partitioned?'partitioned':'worker')+(import.meta.url.endsWith('.ts')?'.ts':'.js')
  const bundle = await build({entryPoints:[resolve(import.meta.dirname,entry)],bundle:true,
    external:['cloudflare:*','node:*'],write:false,format:'esm',platform:'neutral',conditions:['browser'],mainFields:['module','main']})
  return bundle.outputFiles[0].text
}
export async function local(dir:string,definition:Definition,port=0,faults=false,bundle?:string,
                            options:ArchiveOptions={},handleRuntimeStdio?:(stdout:Readable,stderr:Readable)=>void) {
  const script=bundle??await bundleWorker(!!definition.projectors)
  const checked=validateDefinition(definition)
  const store=await archive(resolve(dir,'archive'),options)
  return await startLocal(store,()=>new Miniflare({script,modules:true,host:'127.0.0.1',port,cf:false,
    ...(handleRuntimeStdio && {handleRuntimeStdio}),
    compatibilityDate:'2026-07-14',compatibilityFlags:['nodejs_compat'],
    bindings:{DEFINITION:checked,...(faults && {FAULT_TEST:'local'})},
    serviceBindings:{ARCHIVE:store},
    durableObjects:{OWNERS:{className:'Owner',useSQLite:true},REGISTRY:{className:'Registry',useSQLite:true},
      ...(definition.projectors && {PROJECTORS:{className:'Projector',useSQLite:true}})},
    durableObjectsPersist:resolve(dir,'do'),r2Buckets:['INDEX'],r2Persist:resolve(dir,'r2')}))
}

type Runtime={readonly ready:Promise<unknown>,dispose():Promise<void>}
// Separate construction from readiness so both failure paths can be tested
// without starting a real server.
export async function startLocal(store:Awaited<ReturnType<typeof archive>>,create:()=>Runtime) {
  let mf:Runtime|undefined,closing:Promise<void>|undefined
  async function dispose() {
    try {await store.close()} finally {await mf?.dispose()}
  }
  const close=()=>closing??=dispose()
  try {
    mf=create()
    return {url:String(await mf.ready),close,archiveStats:store.archiveStats}
  } catch(error) {
    try {await close()}
    catch(failure) {throw new AggregateError([error,failure],'local_startup_failed')}
    throw error
  }
}
