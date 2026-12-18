// Archive private trial receipts only after resource teardown or local trial exit.
import {readFile,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {summarize} from '../../../packages/runtime/bench/matrix.ts'
const [kind,id,source]=process.argv.slice(2)
const digest=(s:string)=>createHash('sha256').update(s).digest('hex')
assert(kind==='matrix' || kind==='analytics')
assert(kind==='matrix' ? /^\d{13}$/.test(id) : /^[a-f0-9]{24}$/.test(id))
const name=kind+'-'+id+'.json'
const raw=await readFile(join(tmpdir(),'dotdo-'+name),'utf8')
const record=JSON.parse(raw)
if (kind==='analytics') {
  const input=await readFile(join(import.meta.dirname,'evidence','pilot-'+source+'.json'),'utf8')
  const pilot=JSON.parse(input)
  assert(record.account==='Semantics.dev' && record.seed===id && record.verifiedCleanup &&
    !record.failures.length && Object.keys(record.resources).every(k=>record.cleanup[k]))
  assert.equal(record.sourceHash,pilot.inventory.pilotSHA256)
  for (const entry of Object.values(record.resources) as {id?:string,idHash?:string,name:string}[]) {
    assert(entry.name.includes(id))
    if (entry.id) {entry.idHash=digest(entry.id);delete entry.id}
  }
  if (record.proof) assert.deepEqual(record.proof.commits,pilot.events.find(
    (event:{stage:string})=>event.stage==='independent sink and shadow parity').details.shadow.commits)
} else {
  assert(record.plan.scored===false)
  const runs=record.runs as ReturnType<typeof summarize>[]
  for(const r of runs) {
    assert(/^[a-z0-9-]+$/.test(r.id))
    assert.deepEqual(summarize(join(tmpdir(),'dotdo-'+r.id+'.json.gz')),r)
  }
  const pairs=[]
  for (let i=0;i<runs.length;i+=2) {
    const [a,b]=runs.slice(i,i+2)
    const same=b && a.hash===b.hash && a.revision.bundle===b.revision.bundle && a.revision.driver===b.revision.driver
    const matched=!!(same && a.pass && b.pass)
    const [control,checkpoint]=a.id.startsWith('control-')?[a,b]:[b,a]
    pairs.push({owners:a.owners,projectors:a.projectors,matched,
      ...(matched && {controlP99:control.p99,checkpointP99:checkpoint.p99}),
      ...(!matched && {reason:!same?'missing arm or code mismatch':'admission failure'})})
  }
  record.pairs=pairs
  console.log(pairs)
}
record.sourceSHA256=digest(raw)
const output=JSON.stringify(record,null,2)+'\n'
assert(!/authorization|bearer |secret_access_key|api_token|\/Users\/|\/var\/folders\//i.test(output))
await writeFile(join(import.meta.dirname,'evidence',name),output)
console.log(name,record.verifiedCleanup||record.runs.length)
