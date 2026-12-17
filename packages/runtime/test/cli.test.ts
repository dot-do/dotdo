import test from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {spawn,execFileSync} from 'node:child_process'
import {join} from 'node:path'
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {setTimeout as delay} from 'node:timers/promises'
import {DB} from 'ai-database'
import {createDurableProvider} from 'ai-database/durable'
import {connect} from '../src/client.ts'
import {posters} from './start.ts'
const cli=join(import.meta.dirname,'../src/cli.ts')
test('an invalid prior roster cannot starve automatic publication of a separate namespace',{timeout:25000},async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dotdo-spaces-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const active={...posters,ns:'healthy.example'}
  const def=join(dir,'spaces.ts')
  async function boot(owners:string[]) {
    const stalled={...posters,owners}
    await writeFile(def,'export default '+JSON.stringify([stalled,active]))
    const p=spawn(process.execPath,[cli,'dev','--port','0','--dir',dir,'--definition',def,'--interval','150'])
    const exit=once(p,'exit')
    let diagnostics=''
    p.stderr.on('data',d=>{diagnostics+=d})
    const close=async()=>{ if(p.exitCode===null) p.kill('SIGTERM'); await exit }
    t.after(close)
    await Promise.race([once(p.stdout,'data'),exit.then(()=>{throw Error('dev exited before ready')})])
    const {url,token}=JSON.parse(await readFile(join(dir,'dev.json'),'utf8'))
    return {app:connect(url,token),close,stalled,diagnostics:()=>diagnostics}
  }
  const first=await boot(['original'])
  await first.app.owner(first.stalled,'original').status()
  await first.close()
  const second=await boot(['different'])
  const owner=second.app.owner(active,'posters')
  const receipt=await owner.mutate({type:'Post',id:'1',key:'key',act:'create',event:'create',step:0,data:'{}'})
  for (let i=0;i<50 && (await owner.status()).audited.seq==='0';i++) await delay(100)
  assert.equal((await owner.status()).audited.digest,receipt.digest)
  assert.equal((await second.app.query([active],{kind:'point',id:'1'},{atLeast:[receipt]})).rows.length,1)
  assert.match(second.diagnostics(),/roster_change_requires_migration/)
  await second.close()
})

test('dotdo dev loads a definition, pauses publication, exposes status and reconciles on restart',{timeout:30000},async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dotdo-dev-'))
  const space={...posters,ns:'custom.example/path'}
  const def=join(dir,'spaces.ts')
  await writeFile(def,'export default '+JSON.stringify([space]))
  const start=async (paused=false)=>{
    const p=spawn(process.execPath,[cli,'dev','--port','0','--dir',dir,'--definition',def,'--interval','200',
      ...(paused?['--pause-projection']:[])],{stdio:['ignore','pipe','inherit']})
    const result=once(p,'exit')
    async function close() {
      if (p.exitCode===null) p.kill('SIGTERM')
      const [status]=await result
      assert.equal(status,143) // Miniflare's SIGTERM hook exits with 128 + 15.
    }
    t.after(close)
    await Promise.race([once(p.stdout,'data'),result.then(()=>{throw Error('dev exited before ready')})])
    const {url,token}=JSON.parse(await readFile(join(dir,'dev.json'),'utf8'))
    return {app:connect(url,token),close}
  }
  t.after(async()=>{await rm(dir,{force:true,recursive:true})})
  const first=await start(true)
  const status=()=>JSON.parse(execFileSync(process.execPath,[cli,'status','--dir',dir],{encoding:'utf8'}))[0]
  const database=(client:ReturnType<typeof connect>)=>{
    const provider=createDurableProvider({client,scope:space,route:()=> 'posters'})
    const {db}=DB({Edition:{remaining:'number',next:'number'}},{provider})
    return {db,provider}
  }
  const edition=database(first.app)
  await edition.db.Edition.create('1',{remaining:1,next:40})
  const order={act:'checkout',key:'web-8',step:1,order:'order:web-8'}
  const session=JSON.parse(await readFile(join(dir,'dev.json'),'utf8'))
  const lost=connect(session.url,session.token,async (...args)=>{
    const response=await fetch(...args)
    if (!response.ok) throw Error(await response.text())
    await response.arrayBuffer()
    throw Error('lost_response')
  })
  await assert.rejects(database(lost).provider.reserve('Edition','1',order),/lost_response/)
  const receipt=(await first.app.owner(space,'posters').status()).committed
  assert.equal(status().pending,2)
  await assert.rejects(first.app.query([space],{kind:'point',id:'1'},{atLeast:[receipt]}),/unavailable/)
  await first.close()
  const second=await start()
  try {
    for(let i=0;i<50;i++){
      if ((await second.app.owner(space,'posters').status()).pending===0) break
      await delay(100)
    }
    const {provider,db}=database(second.app)
    const retry=await provider.reserve('Edition','1',order)
    assert.equal(retry.digest,receipt.digest)
    assert.deepEqual(retry.result,{order:'order:web-8',print:40})
    await assert.rejects(provider.reserve('Edition','1',{...order,act:'door',key:'door',order:'other'}),/sold_out/)
    assert.equal((await db.Edition.get('1'))?.remaining,0)
    const snapshot=provider.snapshot({atLeast:[retry]})
    assert.equal((await snapshot.list('Edition',{where:{remaining:0}})).length,1)
    assert.equal((await snapshot.query({kind:'incoming',target:order.order})).rows.length,1)
    const state=status()
    for(const name of ['committed','delivered','audited','published']) assert.equal(state[name].digest,receipt.digest)
    assert.equal((await second.app.query([space],{kind:'point',id:'1'},{atLeast:[receipt]})).rows.length,1)
  } finally {await second.close()}
})
