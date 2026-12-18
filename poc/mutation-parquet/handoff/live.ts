// Bind a single live, partial observation to its completed private trial.
// This command is offline. Do not merge the result into retrospective usage.
import assert from 'node:assert/strict'
import {readFileSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createHash} from 'node:crypto'

const [time,seed]=process.argv.slice(2)
assert(process.argv.length===4 && /^\d{13}$/.test(time) && /^[a-f0-9]{24}$/.test(seed))
const hash=(text:string)=>createHash('sha256').update(text).digest('hex')
const hex=(value:unknown)=>typeof value==='string' && /^[0-9a-f]{64}$/.test(value)
const worker=hash('dotdo-trial-'+seed)
const base=join(tmpdir(),'dotdo-live-usage-'+worker)
const read=(file:string)=>readFileSync(file,'utf8')
const inv=read(join(tmpdir(),'dotdo-preview-'+seed+'.json'))
const state=JSON.parse(inv)
const root=join(import.meta.dirname,'evidence')
const retained=read(join(root,'pilot-'+time+'.json'))
const p=JSON.parse(retained)
const raw=read(join(base,'result.json')),r=JSON.parse(raw)
const claim=read(join(base,'claim.json'))
const {scriptSHA256,schema,started,claimedAt,inventorySHA256,pilotSHA256,resourcesSHA256}=r
assert.deepEqual(JSON.parse(claim),{scriptSHA256,schema,started,claimedAt,inventorySHA256,pilotSHA256,resourcesSHA256})
assert(p.inventory.verified && p.inventory.account==='Semantics.dev' && p.limits.offerSeconds===3600)
assert(p.inventory.inventorySHA256===hash(inv) && p.started===started && scriptSHA256===worker && schema===1)
assert(state.seed===seed && state.created.worker.name==='dotdo-trial-'+seed)
assert(resourcesSHA256===hash(JSON.stringify([state.started,state.created,state.namespaces])))
assert(p.inventory.created.find((v:{kind:string})=>v.kind==='worker').nameHash===worker)
assert([inventorySHA256,pilotSHA256,r.dispatchInventorySHA256,r.querySHA256,r.responseSHA256].every(hex))
assert(r.partial===true && r.scoreEligible===false && r.requests===1 && r.httpStatus===200)
assert(r.status==='observed' || r.status==='no-data')
const {since,until,sent,readAt,querySHA256,responseSHA256,dispatchInventorySHA256,status,sums}=r
const times=[started,since,until,claimedAt,sent,readAt,p.inventory.verified]
assert(times.every((s,i)=>new Date(s).toISOString()===s && (i===0 || times[i-1]<=s)))
assert(since<until && until<claimedAt)
if(status==='observed') {
  assert.deepEqual(Object.keys(sums).sort(),['cpuTimeUs','errors','requests'])
  for(const n of Object.values(sums) as number[])assert(Number.isFinite(n) && n>=0 && n<=Number.MAX_SAFE_INTEGER)
  assert(sums.requests>0 && sums.errors<=sums.requests)
} else assert.equal(sums,null)
const out={schema,worker,started,since,until,claimedAt,sent,readAt,status,sums,
  requests:1,partial:true,scoreEligible:false,querySHA256,responseSHA256,dispatchInventorySHA256,
  claimSHA256:hash(claim),rawSHA256:hash(raw),receiptSHA256:hash(retained)}
writeFileSync(join(root,'live-'+time+'.json'),JSON.stringify(out,null,2)+'\n',{flag:'wx'})
console.log({status,sums,partial:true})
