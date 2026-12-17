// Store only synthetic run evidence and sanitized resource fingerprints, never raw control-plane responses.
import {createHash} from 'node:crypto'
import {readFile,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import assert from 'node:assert/strict'
import {captureEndurance,isEndurance} from '../../../packages/runtime/preview/usage.ts'

const [time,seed]=process.argv.slice(2)
assert(/^\d{13}$/.test(time) && /^[a-f0-9]{24}$/.test(seed))
const digest=(s:string)=>createHash('sha256').update(s).digest('hex')
const result=await readFile(join(tmpdir(),'dotdo-pilot-'+time+'.json'),'utf8')
const inventory=await readFile(join(tmpdir(),'dotdo-preview-'+seed+'.json'),'utf8')
const run=JSON.parse(result)
const state=JSON.parse(inventory)
assert(state.seed===seed && state.account==='Semantics.dev' && state.verified &&
  Object.keys(state.created).every(k=>state.cleanup[k]===true) && !state.failures.length)
assert(Date.parse(run.started)===Number(time) || Math.abs(Date.parse(run.started)-Number(time))<100)
assert(run.started<=state.started && Date.parse(state.started)-Number(time)<90000)
const names=Object.entries(state.created).map(([kind,v])=>{
  const obj=v as {name:string,id?:string}
  assert(obj.name.includes(seed))
  return {kind,name:obj.name,...(obj.id && {idHash:digest(obj.id)})}
})
const last=run.events.at(-1)
assert(['rejected','verified teardown'].includes(last.stage))
if (last.stage==='rejected') {
  last.details.message=last.details.message.replace(/ receipt .+$/,'')
  // Interrupted or inconclusive trials retain the failed stage and counters.
  run.events=run.events.map(({time,stage,details}:{time:string,stage:string,details:unknown},index:number)=>{
    if (stage==='workload failure') {
      const failure=details as {reason:string,digest:string,previous?:string}
      assert(/^[a-f0-9]{64}$/.test(failure.digest) && failure.previous===run.events[index-1]?.stage)
      const known=/^(pilot [a-z ]+|controller [a-z ]+|controller HTTP \d+|preview: [a-zA-Z0-9_ -]{1,80})$/
      const reason=known.test(failure.reason) && digest(failure.reason)===failure.digest ? failure.reason:'unclassified'
      return {time,stage,details:{reason,digest:failure.digest,previous:failure.previous}}
    }
    return {time,stage,...(['rejected','bounded screen','actual sink complete with consumer stopped','two readers and DB snapshot at audited cut','absent final interval detected without a later write','history replay reached sink and published','independent sink and shadow parity'].includes(stage) && {details})}
  })
}
const evidence=state.profile!==undefined || isEndurance(run) ? captureEndurance(result,inventory) : {...run,inventory:{account:state.account,created:names,verified:state.verified,
  counts:state.counts,controlRequests:state.requests,bytesRead:state.bytesRead,cleanup:state.cleanup,
  events:state.events,inventorySHA256:digest(inventory),pilotSHA256:digest(result)}}
const text=JSON.stringify(evidence,null,2)+'\n'
assert(!/authorization|bearer |secret_access_key|api_token|\/Users\/|\/var\/folders\//i.test(text))
await writeFile(join(import.meta.dirname,'evidence','pilot-'+time+'.json'),text)
console.log({status:last.stage,verified:state.verified,inventory:state.requests,client:run.stats.requests})
