import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import test from 'node:test'

const runtime = resolve(import.meta.dirname, '..')
const tsc = join(runtime,'node_modules/typescript/bin/tsc')

// An ordinary external consumer, with no reference to checkout sources.
const consumer = `
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { connect } from '@dotdo/runtime'
import { exportRecovery, verifyRecovery } from '@dotdo/runtime/recovery'
import { writer, type Space } from '@dotdo/runtime/definition'
import { applyPlan, planFork, type BranchPlan } from '@dotdo/runtime/branches'
import { DB } from 'ai-database'
import { createDurableProvider } from 'ai-database/durable'
import { verifyVersion, type Receipt, type Version } from 'digital-objects/durable-contract'

const session: {url:string, token:string, spaces:Space[]} =
  JSON.parse(await readFile('.dotdo/dev.json','utf8'))
const client = connect(session.url,session.token)
const [live, test] = session.spaces
const provider = createDurableProvider({client,scope:live,route:(type,id)=>writer(live,type,id)})
const {db} = DB({Edition:{remaining:'number',next:'number'}},{provider})
const id = 'last-print'
await db.Edition.create(id,{remaining:1,next:40})
const order = {act:'checkout',step:0,key:'web-8',order:'order:web-8'}
const receipt: Receipt = await provider.reserve('Edition',id,order)
assert.deepEqual(await provider.reserve('Edition',id,order),receipt)
assert.deepEqual(receipt.result,{order:'order:web-8',print:40})
const journal: Version[] = await client.owner(live,writer(live,'Edition',id)).history()
assert.equal(journal.length,2)
journal.forEach(verifyVersion)
assert.equal(journal[1].digest,receipt.digest)
const seal = await exportRecovery(session.url,session.token,receipt,'last-print.ndjson')
await verifyRecovery('last-print.ndjson',seal)
assert.equal(seal.pin.seq,'2')
const pin = await client.sync(live)
assert.equal((await provider.snapshot({atLeast:[receipt]}).list('Edition',{where:{remaining:0}})).length,1)
const plan: BranchPlan = await planFork(client,pin,test)
const fork = await applyPlan(client,plan)
assert.equal(fork.receipts.length,1)
const result = await client.query([test],{kind:'incoming',target:'order:web-8'},{asOf:[fork.pin.commit]})
assert.equal(result.rows.length,1)
assert.equal(result.rows[0].id,id)
assert.equal(result.rows[0].branch,'candidate')
if (false) {
  // @ts-expect-error Sequence numbers remain decimal strings.
  const numeric: number = receipt.seq
  // @ts-expect-error The Node entry point supplies a concrete location union.
  const invalid: Space['placement'] = 'unknown-location'
  // @ts-expect-error Unsupported queries must stay outside the public type.
  await client.query([live],{kind:'unknown'})
}
`

test('offline tarballs expose the typed client, Worker provider, DB adapter and executable dotdo dev',
  {timeout:90_000},async t => {
  const dir = await mkdtemp(join(tmpdir(),'dotdo-pack-'))
  const env = { PATH:[dirname(process.execPath),process.env.PATH].join(delimiter),
    NPM_CONFIG_UPDATE_NOTIFIER:'false', NPM_CONFIG_OFFLINE:'true',
    HOME:dir, TMPDIR:dir, LANG:'en_US.UTF-8', WRANGLER_SEND_METRICS:'false' }
  const run = (cmd:string,args:string[],cwd=dir) => {
    try {
      return execFileSync(cmd,args,{cwd,env,timeout:30000,encoding:'utf8',
        stdio:['ignore','pipe','pipe'],maxBuffer:4<<20})
    } catch (err) {
      const e = err as {stdout:string,stderr:string}
      throw Error(cmd + ' failed\n' + e.stdout + e.stderr)
    }
  }
  const modules = join(dir,'node_modules')
  const stage = join(dir,'runtime')
  t.after(() => rm(dir,{recursive:true,force:true}))
  await mkdir(stage)
  await copyFile(join(runtime,'package.json'),join(stage,'package.json'))
  run(process.execPath,[tsc,'-p','tsconfig.build.json','--outDir',join(stage,'dist')],runtime)
  await writeFile(join(dir,'package.json'), JSON.stringify({private:true,type:'module'}))
  const names = ['digital-objects','ai-database','@dotdo/runtime']
  const external: [string,string][] = []
  const link = async (from:string,to:string) => {
    await mkdir(dirname(to),{recursive:true})
    await symlink(await realpath(from),to,'dir')
  }
  // External packages retain their own transitive graphs and pinned versions.
  // None of the three packages under test is symlinked to a workspace.
  for (const name of names) {
    const own = name === '@dotdo/runtime'
    const source = own ? runtime : await realpath(join(runtime,'node_modules',name))
    const [info] = JSON.parse(run('npm',['pack','--offline','--ignore-scripts','--json',
      '--pack-destination',dir],own ? stage : source))
    assert.equal(info.name,name)
    const dest = join(modules,name)
    await mkdir(dest,{recursive:true})
    run('tar',['-xzf',join(dir,info.filename),'--strip-components=1','-C',dest])
    assert.equal(await realpath(dest),join(await realpath(dir),'node_modules',name))
    const pkg = JSON.parse(await readFile(join(dest,'package.json'),'utf8'))
    for (const dependency of Object.keys(pkg.dependencies)) {
      if (!names.includes(dependency))
        external.push([join(source,'node_modules',dependency),join(dest,'node_modules',dependency)])
    }
  }
  const args = ['--noEmit','--module','NodeNext','--target','ES2023','--strict','--types']
  await link(join(runtime,'node_modules/@types/node'),join(modules,'@types/node'))
  await t.test('isolated durable re-export needs only the packed contracts and Node types',async () => {
    // Linking a parser back into pnpm's store would expose hoisted dev-only declarations.
    await writeFile(join(dir,'upstream.ts'),"export { createDurableProvider } from 'ai-database/durable'\n")
    run(process.execPath,[tsc,...args,'node','upstream.ts'])
  })

  for (const [from,to] of external) await link(from,to)
  await link(join(runtime,'node_modules/@cloudflare/workers-types'),join(modules,'@cloudflare/workers-types'))
  await writeFile(join(dir,'consumer.ts'),consumer)
  const files = run(process.execPath,[tsc,...args,'node','--listFiles','consumer.ts'])
  assert.doesNotMatch(files,/[/\\]node_modules[/\\]mdxld[/\\]/,'DB declarations must stay independent of the Markdown parser')
  await writeFile(join(dir,'worker.ts'),`
    import type { createSnapshot } from 'digital-objects'
    import type { DurableOwner } from 'digital-objects/durable-worker'
    import type { Head, Receipt } from 'digital-objects/durable-contract'
    declare const bucket: R2Bucket
    const compatible: Parameters<typeof createSnapshot>[1] = bucket
    declare const owner: DurableOwner
    declare const head: Head
    declare const receipt: Receipt
    await owner.ack(head,receipt)
    // @ts-expect-error An acknowledgement requires a complete head.
    await owner.ack(head,'1')
  `)
  run(process.execPath,[tsc,...args,'@cloudflare/workers-types','--lib','ES2023','worker.ts'])

  // Reproduce npm's bin link for an offline, manually extracted package.
  const root = join(modules,'@dotdo/runtime')
  const manifest = JSON.parse(await readFile(join(root,'package.json'),'utf8'))
  const executable = join(root,manifest.bin.dotdo)
  assert.match(await readFile(executable,'utf8'),/^#!\/usr\/bin\/env node\n/)
  await chmod(executable,0o755)
  const bin = join(modules,'.bin/dotdo')
  await mkdir(dirname(bin))
  await symlink(executable,bin)
  const space = {tenant:'pack',env:'dev',ns:'smoke.invalid/gallery',variant:'control',
    owners:['one'],order:'strict',branch:'main'}
  await writeFile(join(dir,'spaces.ts'),'export default '+JSON.stringify([space,{...space,branch:'candidate'}]))
  const server = spawn(bin,['dev','--definition','spaces.ts','--port','0','--pause-projection'],
    {cwd:dir,env,stdio:['ignore','pipe','inherit']})
  const done = once(server,'exit')
  try {
    await Promise.race([
      once(server.stdout,'data',{signal:AbortSignal.timeout(15000)}),
      done.then(()=>{throw Error('packed CLI exited before readiness')})
    ])
    run(process.execPath,['consumer.ts'])
    for (const cmd of ['sync','status']) {
      const states = JSON.parse(run(bin,[cmd]))
      assert.equal(states.length,2)
      assert.deepEqual(states.map((s:{receipts:number})=>s.receipts),[2,1])
      for (const status of states) {
        assert.equal(status.pending,0)
        assert.deepEqual(status.audited,status.committed)
        assert.deepEqual(status.published,status.committed)
      }
    }
  } finally {
    if (server.exitCode === null) server.kill('SIGTERM')
    await done
  }
})

