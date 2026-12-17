// Attach delayed provider measurements to the exact, already disposed pilot.
// Never read raw credentials or upload resource identifiers to the ledger.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {readFile,writeFile} from 'node:fs/promises'
import {analyze} from '../../../packages/runtime/bench/cost.ts'

const [run,read]=process.argv.slice(2)
assert(process.argv.length===4 && /^\d{13}$/.test(run) && /^\d{13}$/.test(read))
const directory=join(import.meta.dirname,'evidence')
const path=join(tmpdir(),'dotdo-meters-'+run+'-'+read+'.json')
const raw=await readFile(path,'utf8')
const pilotText=await readFile(join(directory,'pilot-'+run+'.json'),'utf8')
const digest=(text:string)=>createHash('sha256').update(text).digest('hex')
const pilot=JSON.parse(pilotText)
const report=JSON.parse(raw)
assert(report.inventorySHA256===pilot.inventory.inventorySHA256 && report.started===pilot.started)
assert(report.diagnostics && report.requests>0 && report.requests<=16 && Number.isSafeInteger(report.requests))
assert(Date.parse(report.readAt)-Date.parse(pilot.inventory.verified)>=900000)
assert(Math.abs(Date.parse(report.readAt)-Number(read))<5000)
assert(Date.parse(report.since)<=Date.parse(report.started) && Date.parse(report.until)>=Date.parse(pilot.inventory.verified))
assert(!/authorization|bearer |secret_access_key|api_token|\/Users\/|\/var\/folders\/|dotdo-trial-|\b[0-9a-f]{24,32}\b/i.test(raw))
const rates=analyze(pilot,report)
assert('observed' in rates && rates.teardownVerified && !rates.prices.scoreEligible)
const conflicts=rates.caveats.filter(s=>s.startsWith('Scoped totals below'))
const result={...report,rawSHA256:digest(raw),receiptSHA256:digest(pilotText),
  priceEstimate:rates.prices,conflicts,limitations:rates.caveats,
  eligible:false}
const dest=join(directory,'usage-'+run+'-'+read+'.json')
await writeFile(dest,JSON.stringify(result,null,2)+'\n',{flag:'wx'})
console.log({run,read,scenario:pilot.scenario,scopedSubtotalUSD:rates.prices.scopedSubtotalUSD,
  missing:rates.prices.missing,conflicts,diagnostics:Object.keys(report.failures)})
