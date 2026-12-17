// Summarize only a settled, independently checked window. Never copy a
// deployment URL, raw diagnostic, receipt, application body or private path.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFile,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {auditWindow} from '../../../packages/runtime/bench/audit-window.ts'

const [directory,label]=process.argv.slice(2)
assert(process.argv.length===4 && /^[a-z][a-z0-9-]{0,30}$/.test(label))
const audit=await auditWindow(directory)
assert(audit.status!=='invalid' && audit.status!=='unfinished',JSON.stringify(audit))
const raw=await readFile(join(directory,'result.json'))
assert.equal(createHash('sha256').update(raw).digest('hex'),audit.resultSha256)
const run=JSON.parse(raw.toString())
const {revision,id,variant,campaignId,startedAt,meters:m,sql,storage,observerProcessCpuMicros}=run
assert([id,variant,campaignId].every(key=>/^[a-zA-Z0-9_.-]{1,100}$/.test(key)))
assert.equal(startedAt,new Date(startedAt).toISOString())
const numbers=(o:Record<string,number>|null,keys?:string[])=>{
  if (!o) return null
  const pairs=Object.entries(o).filter(([key])=>!keys || keys.includes(key))
  assert(pairs.every(([k,n])=>/^[a-zA-Z0-9_]{1,48}$/.test(k) && Number.isFinite(n)))
  return Object.fromEntries(pairs)
}
// Store only numeric statistics for named phases. Full intervals remain in
// the hash-bound raw report. They are diagnostics and cannot change admission.
function summarizeStalls(s:typeof run.stalls) {
  assert(s.schema===1 && s.unfinished===0)
  const phases=['sample','arrival','send','attempt','receipt','record','source','sink','object',
    'sql','history','capture','retry','publish','query','observe','driver']
  const fields=['count','totalMs','maxMs']
  const timer=['ticks','maxGapMs']
  return {main:numbers(s.main,timer),peer:numbers(s.peer,timer),
    mixed:numbers(s.correlation.mixed,fields),mainOnly:numbers(s.correlation.mainOnly,fields),
    complete:s.correlation.complete===true,
    phases:Object.fromEntries(phases.filter(k=>s.phases[k]).map(k=>[k,numbers(s.phases[k],fields)]))}
}
const issues=['owner_restarted','registry_unavailable','registry_restarted']
assert(sql.issues.every((i:string)=>issues.includes(i)))
const observation={...(run.stalls && {stalls:summarizeStalls(run.stalls)}),sql:{complete:sql.complete,issues:sql.issues,owner:numbers(sql.ownerSql),
  registry:numbers(sql.registrySql),usage:numbers(sql.usage),pendingBefore:sql.pendingBefore,
  pendingAfter:sql.pendingAfter,peakPendingPerWake:sql.peakPendingPerWake},
  meters:numbers(m),client:numbers(run.http),storageBytes:numbers(storage,['archive','do','r2']),
  observerCpuMicros:numbers(observerProcessCpuMicros),eventLoopP99Ms:run.eventLoopP99Ms,
  capacityFailure:run.capacityFailure,generatorLimited:run.generatorLimited,
  observerLimited:run.observerLimited,clockUncertain:run.clockUncertain}
const rates=audit.exact ? Object.fromEntries(['accepted','committed','audited','sinkVerified','queryable','verified'].map(k=>{
  assert.equal(run[k],audit.verified)
  return [k,run[k]*1000/run.elapsedMs]
})) : null
// The private configuration records the control plane separately from the
// deployed bundle. Bind the exact session and controller sources for replays.
const controllerKeys=['controller','access','sessionProcess','sessionHelper']
const controller=controllerKeys.map(k=>revision[k])
if(controller.some(Boolean))assert(controller.every(v=>typeof v==='string' && /^[0-9a-f]{64}$/.test(v)))
const proof={...(controller.every(Boolean)?{controllerSHA256:createHash('sha256').update(JSON.stringify(controller)).digest('hex')}:{}),
  id,variant,campaignId,startedAt,dotdo:revision.dotdo,primitives:revision.primitives,
  transport:run.fixed.format,intervalMs:run.fixed.intervalMs,independent:audit,reported:observation,
  ratesIncludingWarmupDrainAndReplay:rates,allInUSD:null,capacity:null}
const text=JSON.stringify(proof,null,2)+'\n'
assert(!/authorization|bearer |secret_access_key|api_token|\/Users\/|\/var\/folders\//i.test(text))
const out=join(import.meta.dirname,'evidence','window-'+label+'.json')
await writeFile(out,text,{flag:'wx'})
console.log({label,verified:audit.verified,pass:audit.pass,failures:audit.failures,p99:run.p99Ms,
  oldest:run.oldestPendingMs,reads:m.queryReads,bytes:m.queryBytes,backlog:run.backlogStable,
  elapsed:run.elapsedMs,admitted:run.pass,capacity:null,allInUSD:null})
