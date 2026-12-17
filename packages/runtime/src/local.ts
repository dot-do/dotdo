import {build} from 'esbuild'
import {Miniflare} from 'miniflare'
import {resolve} from 'node:path'
import {archive} from './archive.ts'
import {validateDefinition, type Definition} from './definition.ts'

export async function bundleWorker(partitioned=false) {
  const entry=(partitioned?'partitioned':'worker')+(import.meta.url.endsWith('.ts')?'.ts':'.js')
  const bundle = await build({entryPoints:[resolve(import.meta.dirname,entry)],bundle:true,
    external:['cloudflare:*','node:*'],write:false,format:'esm',platform:'neutral',conditions:['browser'],mainFields:['module','main']})
  return bundle.outputFiles[0].text
}
export async function local(dir:string,definition:Definition,port=0,faults=false,bundle?:string) {
  const mf = new Miniflare({script:bundle ?? await bundleWorker(!!definition.projectors),modules:true,host:'127.0.0.1',port,cf:false,
    compatibilityDate:'2026-07-14',compatibilityFlags:['nodejs_compat'],
    bindings:{DEFINITION:validateDefinition(definition),...(faults && {FAULT_TEST:'local'})},
    serviceBindings:{ARCHIVE:await archive(resolve(dir,'archive'))},
    durableObjects:{OWNERS:{className:'Owner',useSQLite:true},REGISTRY:{className:'Registry',useSQLite:true},
      ...(definition.projectors && {PROJECTORS:{className:'Projector',useSQLite:true}})},
    durableObjectsPersist:resolve(dir,'do'),r2Buckets:['INDEX'],r2Persist:resolve(dir,'r2')})
  try {
    return {url:String(await mf.ready),close:()=>mf.dispose()}
  } catch(e) { await mf.dispose(); throw e }
}
