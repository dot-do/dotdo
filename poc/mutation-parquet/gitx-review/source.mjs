// Bundle the two local checkouts without building or changing either one.
import { build } from 'esbuild'
import { resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'

const roots = { submodule:resolve(import.meta.dirname,'../../../vm/gitx'),
  sibling:resolve(import.meta.dirname,'../../../../gitx') }
for(const root of Object.values(roots)) if(!existsSync(root+'/src/pack/format.ts')) throw Error('Missing checkout '+root)
const source=`
export {createPackfile} from '${roots.submodule}/src/pack/format.ts'
export {generatePackfile} from '${roots.sibling}/src/pack/generation.ts'
export {unpackPackfile} from '${roots.sibling}/src/pack/unpack.ts'
export {createStreamingPackWriter, createStreamingPackReader} from '${roots.sibling}/src/wire/streaming.ts'
export {StreamingSHA1} from '${roots.sibling}/src/utils/sha1.ts'
export {decodeTypeAndSize, encodeTypeAndSize, packObjectTypeToString} from '${roots.sibling}/src/pack/format.ts'
`
const {outputFiles}=await build({absWorkingDir:import.meta.dirname,stdin:{contents:source,resolveDir:import.meta.dirname},
  bundle:true,write:false,nodePaths:[import.meta.dirname+'/node_modules'],format:'esm',platform:'node'})
const bytes=outputFiles[0].contents
export const version={...Object.fromEntries(Object.entries(roots).map(([name,cwd])=>
  [name,execFileSync('git',['rev-parse','HEAD'],{cwd,encoding:'utf8'}).trim()])),
  bundleSha256:createHash('sha256').update(bytes).digest('hex')}
export const gitx=await import('data:text/javascript;base64,'+Buffer.from(bytes).toString('base64'))
