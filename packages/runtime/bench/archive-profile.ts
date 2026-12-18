import assert from 'node:assert/strict'
import {existsSync,linkSync,lstatSync,readFileSync,unlinkSync} from 'node:fs'
import {basename,join} from 'node:path'
import {sha256} from 'digital-objects/durable-contract'

// The workerd bundle excludes the local service and its dynamically loaded
// worker. Bind the Node sources separately in both parent and child.
export function fingerprint() {
  const hash=(file:string)=>sha256(readFileSync(join(import.meta.dirname,file),'utf8'))
  return {driver:hash('driver.ts'),sustained:hash('sustained.ts'),runner:hash('window.ts'),
    client:hash('../src/client.ts'),trigger:hash('../src/trigger.ts'),audit:hash('audit-window.ts'),
    archive:hash('../src/archive-inventory.ts'),local:hash('../src/local.ts'),pair:hash('receipt-pairs.ts'),
    witness:hash('stall-witness.ts'),service:hash('../src/archive.ts'),profile:hash('archive-profile.ts'),
    archiveStats:hash('../src/archive-stats.ts'),archivePool:hash('../src/archive-lanes.ts'),
    archiveLane:hash('../src/archive-lane.ts')}
}

export type ArchiveMode='lanes'|'lanes-only'|'lanes4'
export function laneVariant(mode:ArchiveMode,lanes:1|2|4) {
  assert(lanes===1 || lanes===(mode==='lanes4'?4:2),'invalid paired archive width')
  const journal=mode==='lanes-only' || lanes>1
  return (journal?'checkpoint-one-session-receipt-journal-overlap':'checkpoint')+'-lanes'+lanes
}

// Only the parent can prove normal process exit. Leave an interrupted child's
// output unsealed. A completed rejection legitimately exits with status 1.
export function settleChild(dir:string,campaign:string,variant:string,
  child:{error?:Error,signal:string|null,status:number|null}) {
  assert(!child.error && child.signal===null && (child.status===0 || child.status===1),'abnormal trial exit')
  assert(!existsSync(join(dir,'state')),'trial cleanup incomplete')
  const pending=join(dir,'result.pending')
  const file=lstatSync(pending)
  assert(file.isFile() && file.size<=4<<20,'unsettled trial output')
  const source=readFileSync(pending,'utf8')
  const result=JSON.parse(source)
  const prefix='dotdo-window-'+result.id+'-'
  assert(typeof result.id==='string' && basename(dir).startsWith(prefix) &&
    /^[A-Za-z0-9]{6}$/.test(basename(dir).slice(prefix.length)) && result.campaignId===campaign &&
    result.variant===variant && typeof result.pass==='boolean' && child.status===(result.pass?0:1),
    'trial exit mismatch')
  linkSync(pending,join(dir,'result.json'))
  unlinkSync(pending)
  return {result,hash:sha256(source)}
}
