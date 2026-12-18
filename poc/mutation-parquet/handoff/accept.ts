// Verify only committed code in fresh temporary trees. No Git hooks, workspace edits or deployment.
import {mkdtempSync,writeFileSync,rmSync,mkdirSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,dirname,resolve,basename} from 'node:path'
import {spawnSync,execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'

assert.equal(process.argv.length,2)
const dot=resolve(import.meta.dirname,'../../..')
const primitives=resolve(dot,'primitives')
// Miniflare embeds the absolute fixture path into a single filename.
const dir=mkdtempSync(join(process.platform==='darwin' ? '/private/tmp' : tmpdir(),'dd-'))
const started=new Date().toISOString()
const receipt=dir+'.json'
const revision=(cwd:string)=>execFileSync('git',['rev-parse','HEAD'],{cwd,encoding:'utf8'}).trim()
const revisions={dotdo:revision(dot),primitives:revision(primitives)}
assert.equal(revisions.primitives,execFileSync('git',['rev-parse','HEAD:primitives'],{cwd:dot,encoding:'utf8'}).trim(),
  'Run git submodule update --init -- primitives before acceptance')
const evidence:{command:string,status:number|null,elapsed:number,hash:string,summary:string[]}[]=[]
const save=(verified=false)=>writeFileSync(receipt,JSON.stringify({started,verified,revisions,node:process.version,evidence},null,2)+'\n',{mode:0o600})
console.log(receipt,revisions)
function run(cwd:string,command:string,args:string[],name=basename(command)+' '+args.join(' '),settings:Record<string,string>={}) {
  console.log(name)
  const at=Date.now()
  const child=spawnSync(command,args,{cwd,encoding:'utf8',timeout:360000,maxBuffer:32<<20,
    env:{...process.env,...settings,CI:'true',NO_COLOR:'1',FORCE_COLOR:'0',PATH:dirname(process.execPath)+':'+process.env.PATH}})
  const log=(child.stdout||'')+(child.stderr||'')
  const lines=log.replace(/\x1b\[[0-9;]*m/g,'').split('\n')
  const summary=lines.filter(l=>/^# (?:tests|pass|fail|skipped|cancelled|duration_ms) |^\s*(?:Test Files|Tests)\s+\d+ passed/.test(l))
  evidence.push({command:name,status:child.status,elapsed:Date.now()-at,hash:createHash('sha256').update(log).digest('hex'),summary})
  save()
  if (child.status!==0) {
    writeFileSync(receipt+'.failure',log,{mode:0o600})
    console.error(lines.slice(-18).join('\n').replace(/[a-zA-Z0-9_-]{35,}/g,'…'))
    throw child.error||Error('failed '+name)
  }
  if(summary.length)console.log(summary.join(' '))
}
try {
  for(const [source,target,rev,paths] of [
    [dot,'dotdo',revisions.dotdo,['packages/runtime','poc/mutation-parquet/handoff']],
    [primitives,'dotdo/primitives',revisions.primitives,[]]
  ] as const){
    const out=join(dir,target)
    mkdirSync(out)
    const tar=join(dir,target+'.tar')
    run(source,'git',['archive','--format=tar','-o',tar,rev,...paths],'git archive '+target+' '+rev)
    run(out,'tar',['-xf',tar],'extract '+target)
    writeFileSync(join(out,'.dotdo-archive-revision'),rev+'\n',{mode:0o600,flag:'wx'})
  }
  const sibling=join(dir,'dotdo/primitives')
  const runtime=join(dir,'dotdo/packages/runtime')
  run(join(dir,'dotdo/poc/mutation-parquet/handoff'),process.execPath,
    ['--test','score.test.ts','release-audit.test.ts','inventory-page.test.ts'])
  run(sibling,'pnpm',['--filter','primitives','--filter','digital-objects','--filter','ai-database...',
    'install','--frozen-lockfile','--offline','--ignore-scripts'])
  run(sibling,'pnpm',['-r','--filter','ai-database...','exec','tsc','-p','tsconfig.json'])
  const digital=join(sibling,'packages/digital-objects')
  const database=join(sibling,'packages/ai-database')
  run(digital,'pnpm',['run','test:owner'])
  run(digital,'pnpm',['run','test'])
  run(database,'pnpm',['exec','vitest','run',...['durable-provider','digital-objects-integration',
    'dataloader','edge-direction','provider-capabilities','memory-provider','db-provider-port','docs-rels-schema',
    'forward-exact','backward-exact','context','events','schema','batch-loading'].map(name=>'test/'+name+'.test.ts')])
  run(database,'pnpm',['exec','vitest','run','--config','vitest.offline-workers.config.ts'],
    'AI_DATABASE_WORKER_SUITE=core pnpm exec vitest run --config vitest.offline-workers.config.ts',
    {AI_DATABASE_WORKER_SUITE:'core',WRANGLER_SEND_METRICS:'false'})
  run(runtime,'npm',['ci','--offline','--no-audit','--no-fund'])
  const auditFiles=['accept','inventory-page','inventory-page.test','latency','overlap','release-audit','release-audit.test','score','score.test','series']
  run(runtime,process.execPath,['node_modules/typescript/bin/tsc','--target','ES2023','--module','ESNext',
    '--moduleResolution','Bundler','--types','node','--skipLibCheck','--allowImportingTsExtensions','--noEmit','--strict',
    ...auditFiles.map(file=>'../../poc/mutation-parquet/handoff/'+file+'.ts')])
  for(const task of ['typecheck','build','test'])run(runtime,'npm',['run',task])
  assert(readFileSync(join(runtime,'dist/cli.js'),'utf8').startsWith('#!'))
  save(true)
} finally {
  rmSync(dir,{force:true,recursive:true})
}
