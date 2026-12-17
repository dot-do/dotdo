import {build} from 'esbuild'
import {Miniflare} from 'miniflare'
import {resolve} from 'node:path'
import {sha256} from 'digital-objects/durable-contract'
import {validateDefinition, type Space} from '../src/definition.ts'
export const posters: Space = {tenant:'shop',env:'dev',ns:'prints.example/gallery',branch:'main',variant:'control',
  owners:['posters'],order:'strict'}

export async function start(dir: string, spaces=[posters]) {
  const token = crypto.randomUUID()
  const definition = validateDefinition({spaces,expires:Date.now()+600000,
    principals:[{actor:'clerk',session:'store',hash:sha256(token),scopes:spaces,write:true,operate:true}]})
  const bundle = await build({entryPoints:[resolve(import.meta.dirname,'../src/worker.ts')],bundle:true,
    external:['cloudflare:*','node:*'],write:false,format:'esm',platform:'neutral',mainFields:['module','main']})
  const mf = new Miniflare({script:bundle.outputFiles[0].text,modules:true,host:'127.0.0.1',
    compatibilityDate:'2026-07-14',compatibilityFlags:['nodejs_compat'],
    bindings:{DEFINITION:definition,FAULT_TEST:'local'},
    durableObjects:{OWNERS:{className:'Owner',useSQLite:true},REGISTRY:{className:'Registry',useSQLite:true}},
    durableObjectsPersist:resolve(dir,'do'),r2Buckets:['INDEX'],r2Persist:resolve(dir,'r2')})
  return {url:String(await mf.ready),token,close:()=>mf.dispose()}
}
