// Run from a Node 22.19+ checkout with the pinned POC dependencies installed.
// No hosted calls, shared secrets, installs or project mutations.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, dirname, resolve } from 'node:path'

const here = import.meta.dirname
const poc = resolve(here, '..')
const dotdo = resolve(poc, '../..')
const primitives = resolve(process.env.PRIMITIVES_ROOT || resolve(dotdo, '../primitives.org.ai'))
const provider = resolve(primitives, 'packages/digital-objects/src/memory-provider.ts')
const gitx = resolve(dotdo, 'vm/gitx/packages/core/objects/blob.ts')
const workerd = resolve(process.env.WORKERD || resolve(poc, 'node_modules/.bin/workerd'))
const [major,minor] = process.versions.node.split('.').map(Number)
assert(major > 22 || (major === 22 && minor >= 19), 'Use Node 22.19+ with native TypeScript support')
assert(existsSync(provider), 'Set PRIMITIVES_ROOT to a primitives.org.ai checkout')
assert(existsSync(gitx), 'Initialize vm/gitx at the pinned submodule revision')
assert(existsSync(workerd), 'Install dependencies via npm ci in poc/mutation-parquet or set WORKERD')
const env = { PATH: [dirname(process.execPath), process.env.PATH].join(delimiter), HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
  LANG: 'en_US.UTF-8', DIGITAL_OBJECTS_SOURCE: provider, WORKERD: workerd,
  WRANGLER_SEND_METRICS: 'false', npm_config_audit: 'false', npm_config_fund: 'false' }

function run(cwd: string, cmd: string, ...args: string[]) {
  console.log('Running',cmd,...args)
  const result = spawnSync(cmd,args,{cwd,stdio:'inherit',env,timeout:300000})
  if(result.error)throw result.error
  assert.equal(result.status,0,'Check failed for '+args.join(' '))
}

run(dotdo,'git','rev-parse','HEAD')
run(primitives,'git','rev-parse','HEAD')
run(poc,workerd,'--version')
run(dotdo,'npm','--prefix','packages/analytics','run','test:r2-sql')
run(poc,process.execPath,'--test','handoff/score.test.ts')
run(poc,'npm','test')
run(poc,process.execPath,'parity.ts')
run(poc,process.execPath,'replay.mjs')
run(poc,process.execPath,'branches/edge-fsck.mjs')
run(poc,process.execPath,'basin/compare.ts','--local','1797519632444')
console.log('Research baseline checks passed. Record integrated release tests separately.')
