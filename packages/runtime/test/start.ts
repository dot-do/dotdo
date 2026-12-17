import {build} from 'esbuild'
import {Miniflare} from 'miniflare'
import {resolve} from 'node:path'

export async function start(dir: string) {
  const bundle = await build({entryPoints:[resolve(import.meta.dirname,'legacy.ts')],bundle:true,
    external:['cloudflare:workers'],write:false,format:'esm'})
  const mf = new Miniflare({script:bundle.outputFiles[0].text,modules:true,
    compatibilityDate:'2026-07-14', durableObjectsPersist:dir})
  return {url:String(await mf.ready),token:'local',close:()=>mf.dispose()}
}
