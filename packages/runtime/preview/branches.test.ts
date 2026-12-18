import assert from 'node:assert/strict'
import {mkdtemp, readdir, readFile, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {gzipSync} from 'node:zlib'
import {connect} from '../src/client.ts'
import {writer} from '../src/definition.ts'
import {start} from '../test/start.ts'
import {branchSpaces, rehearseBranches} from './branches.ts'

for(const profile of ['scan','compact'] as const)
test(profile+' public branch rehearsal recovers across a staged workerd restart and audits both generations', async t => {
  const dir = await mkdtemp(join(tmpdir(),'dotdo-rehearsal-'))
  const spaces = branchSpaces()
  const [live] = spaces
  const open = () => start(dir, spaces, [live],profile)
  let dev = await open()
  t.after(async () => { await dev.close(); await rm(dir,{recursive:true,force:true}) })

  const stages:string[] = []
  let calls = 0, mutations = 0, restarted = false
  const send = (role:'admin'|'read'):typeof fetch => async (url, init) => {
    const path = new URL(String(url)).pathname
    const headers = new Headers(init?.headers)
    headers.set('authorization', 'Bearer '+dev[role])
    const endpoint = new URL(path,dev.url)
    calls++
    if (path==='/v1/mutate') mutations++
    if (path==='/v1/sync') assert.equal(JSON.parse(String(init?.body)).options.repair,false)
    if (path==='/v1/restore' && !restarted) {
      assert(stages.includes('restore requested'))
      const body = JSON.parse(String(init?.body))
      body.input.stopAfter = 'staged'
      const response = await fetch(endpoint,{...init,headers,body:JSON.stringify(body)})
      assert.equal(await response.text(),'injected_staged')
      await dev.close()
      dev = await open()
      restarted = true
      // Only the roll delay is simulated. The fence, replacement SQLite log,
      // registry intent and subsequent publication all run in workerd.
      return new Response('unavailable: missing sink intervals',{status:503})
    }
    return fetch(endpoint,{...init,headers})
  }
  const operator = connect(dev.url,dev.admin,send('admin'))
  const reader = connect(dev.url,dev.read,send('read'))
  const inbox = {
    async list() { return [{key:'inbox/all.json.gz'}] },
    async read() {
      // Repackage actual local archive bytes as a mixed-generation Pipeline
      // file. Include an at-least-once replay of the entire file.
      const archive = join(dir,'archive')
      const rows = []
      for (const key of await readdir(archive)) {
        if (key.endsWith('.ndjson')) {
          const text = await readFile(join(archive,key),'utf8')
          rows.push(...text.trimEnd().split('\n').map(payload=>({payload})))
        }
      }
      return gzipSync(JSON.stringify(rows)+'\n'+JSON.stringify(rows)+'\n')
    }
  }
  const result = await rehearseBranches(operator, spaces, async (stage,details) => {
    assert.doesNotMatch(JSON.stringify(details),new RegExp(dev.admin+'|'+dev.read))
    stages.push(stage)
  }, {rollMs:0, reader, inbox})
  assert(restarted)
  assert.equal(result.proof?.unique,16)
  assert((result.proof?.duplicates ?? 0)>=16)
  assert.equal(result.proof?.complete,true)
  assert.equal(result.shadows.length,9)
  assert(result.shadows.every(s=>s.owners===2))
  assert.equal(result.shadows.reduce((n,s)=>n+s.queries,0),82)
  assert.equal(result.restored.heads.filter(h=>h.gen===2).length,1)
  assert.equal(result.retry.gen,2)
  assert.equal(result.retry.seq,'4')
  assert(mutations<20)
  assert(calls<250)
  t.diagnostic(JSON.stringify({calls,mutations,stages}))
})

test('a nonempty variant stops the rehearsal before any seed is written', async t => {
  const dir = await mkdtemp(join(tmpdir(),'dotdo-occupied-'))
  const spaces = branchSpaces()
  const dev = await start(dir,spaces)
  t.after(async () => { await dev.close(); await rm(dir,{recursive:true,force:true}) })
  const client = connect(dev.url,dev.admin)
  const [live,,holdout] = spaces
  const input = {type:'Post',id:'existing',event:'seed',act:'initial',key:'initial',step:0,data:'{}'}
  await client.owner(holdout,writer(holdout,input.type,input.id)).mutate(input)
  await client.sync(holdout)
  await assert.rejects(rehearseBranches(client,spaces,async ()=>{}, {rollMs:0}),/expected fresh branch spaces/)
  for (const owner of live.owners) assert.deepEqual(await client.owner(live,owner).history(),[])
})
