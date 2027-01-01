// Run only against the approved Semantics.dev sandbox. Never send account
// credentials to the Worker. Only a locally generated status capability is
// retained for follow-up, in an owner-only directory outside the checkout.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readFile, mkdir, writeFile, rename, unlink, lstat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { digest } from '../shared.mjs'
import { buildWorker } from '../build.mjs'
import { session } from '../transport/pipeline-session.mjs'
import { removeSavedWorker, temporaryWorker, retry } from '../hosted/temporary-worker.mjs'

const dir=join(homedir(),'Library','Application Support','dotdo-idle-20261219')
const privateFile=join(dir,'run.json')
const day=86400000
const iso=n=>n?new Date(n).toISOString():null
const save=async(name,record)=>{
  const tmp=join(dir,name+'-'+randomBytes(6).toString('hex'))
  await writeFile(tmp,JSON.stringify(record,null,2)+'\n',{flag:'wx',mode:0o600})
  await rename(tmp,join(dir,name+'.json'))
}

async function invoke(info,operation,anonymous=false) {
  const site=new URL(info.origin)
  assert(site.origin===info.origin && site.protocol==='https:' &&
    site.hostname.startsWith(info.name+'.') && site.hostname.endsWith('.workers.dev'))
  const r=await fetch(info.origin+'/'+operation,{method:'POST',redirect:'error',
    headers:anonymous?{}:{authorization:info.bearer},signal:AbortSignal.timeout(55000)})
  if(anonymous) return r.status
  assert.equal(r.status,200,'Trial request returned HTTP '+r.status)
  return r.json()
}

function summary(result) {
  const {state:s,alarm}=result
  assert(s?.version===1)
  const rounds={}
  for (const [label,round] of Object.entries(s.rounds)) {
    const rows=Object.entries(round.rows)
    const wiped=rows.filter(([k])=>k.includes('-wipe')).map(([,r])=>r)
    const fresh=rows.filter(([k])=>k.includes('-new')).map(([,r])=>r)
    rounds[label]={at:iso(round.at),valid:wiped.filter(r=>r.valid).length,
      same:wiped.filter(r=>r.valid&&r.colo===r.from).length,
      movedToAnchor:wiped.filter(r=>r.changed).length,
      changes:wiped.map(r=>r.from+'-'+r.colo),fresh:fresh.map(r=>r.colo),
      invalid:rows.filter(([,r])=>!r.valid).map(([k])=>k)}
  }
  return {phase:s.phase,anchors:s.anchors,zero:iso(s.zero),cleared:Object.keys(s.clears.initial??{}).length,
    hour:iso(s.zero+3600000),day:iso(s.zero+day),week:iso(s.zero+7*day),recleared:iso(s.recleared),
    next:s.next,due:iso(s.due),alarm:iso(alarm),extend:s.extend,failedAt:s.failedAt,rounds}
}
async function launch(){
  assert(!await lstat(privateFile).then(()=>true,e=>{if(e.code!=='ENOENT')throw e;return false}),'Trial already exists')
  const script = await buildWorker(import.meta.dirname, 'idle-worker.mjs')
  const auth=await session()
  const name='pq-idle-'+randomBytes(10).toString('hex')
  const worker=await temporaryWorker({...auth,name})
  const {origin,bearer}=worker
  assert.equal((await worker.namespaces()).length,0)
  const expires=Date.now()+46*day
  const info={name,origin,bearer,expires,code:await digest(script)}
  const bindings = [
    { type: 'durable_object_namespace', name: 'PROBES', class_name: 'Probe' },
    { type: 'json', name: 'START_BY', json: Date.now() + 600000 },
  ]
  await writeFile(privateFile,JSON.stringify(info),{flag:'wx',mode:0o600})
  let armed=false
  try {
    await worker.deploy({ script, bindings, expires })
    await wait(25000)
    await retry(async()=>assert((await invoke(info,'ready')).ready),10)
    assert.equal(await invoke(info,'status',true),403)
    const namespaces=await worker.namespaces()
    assert(namespaces.length===1 && namespaces[0].use_sqlite && /^[a-f0-9]{32}$/.test(namespaces[0].id))
    info.namespace=namespaces[0].id
    await save('run',info)
    const result=await invoke(info,'start')
    const s=summary(result)
    assert(s.phase==='waiting' && s.next==='hour' && s.alarm===s.due && s.cleared===24)
    assert.equal(Object.keys(result.state.seed).length,40)
    assert.deepEqual(await invoke(info,'status'),result)
    await save('initial',result)
    armed=true
    console.log(JSON.stringify({...s,privateGate:403,controllerMatches:true,source:info.code}))
  } finally {
    if (!armed) {
      const cleanup={}
      await worker.remove(cleanup)
      await retry(async()=>assert.equal((await worker.namespaces()).length,0))
      await unlink(privateFile)
      console.log('Failed start cleaned up and absence checked.')
    }
  }
}

async function remove(info) {
  const cleanup = await removeSavedWorker(await session(), info)
  await save('cleanup', { ...cleanup, at: iso(Date.now()), source: info.code })
  await unlink(privateFile)
  console.log('Cleanup verified. Worker and namespace absent.')
}

async function monitor(command) {
  const stat=await lstat(privateFile)
  assert(stat.isFile()&&!(stat.mode&0o077))
  const info=JSON.parse(await readFile(privateFile,'utf8'))
  assert(/^pq-idle-[\da-f]{20}$/.test(info.name))
  if(command==='finish' && Date.now()>=info.expires) return remove(info)
  if(command==='finish') {
    const previous = await readFile(join(dir, 'terminal.json'), 'utf8').then(JSON.parse).catch(e => {
      if (e.code !== 'ENOENT') throw e
    })
    if (previous?.source === info.code && previous.run === await digest(info.name)) return remove(info)
  }
  const result=await invoke(info,'status')
  const s=summary(result)
  await save('latest',result)
  console.log(JSON.stringify(s))
  if(command==='finish' && ['complete','failed'].includes(s.phase)){
    await save('terminal',{run:await digest(info.name),source:info.code,result})
    await remove(info)
  }
}
try {
  const cmd=process.argv[2]
  assert(['start','check','finish'].includes(cmd),'Expected start, check or finish')
  await mkdir(dir,{mode:0o700,recursive:true})
  const stat=await lstat(dir)
  assert(stat.isDirectory() && !(stat.mode&0o077))
  if(cmd==='start')await launch()
  else await monitor(cmd)
} catch(e) {
  console.error(String(e.message).split('\n')[0].replace(/[a-zA-Z0-9_-]{24,}/g,'[redacted]').slice(0,160))
  process.exitCode=1
}
