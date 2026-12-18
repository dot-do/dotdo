import type {Head} from 'digital-objects/durable-contract'

/** Cumulative cursor counters for one wake. A new instance breaks continuity. */
export interface SqlSample {
  instance:string
  since:number
  statements:number
  errors:number
  rowsRead:number
  rowsWritten:number
  databaseBytes:number
}
export interface Egress {
  seen:number
  status:'disabled'|'unavailable'|'observed'
  colo:string|null
  source:'cf.json'
}
export interface Sample {
  seen:number
  committed:Head
  delivered:Head
  audited:Head
  published:Head
  receipts:number
  pending:number
  backlogCap:number
  oldestPendingAt:number|null
  oldestPendingMs:number
  deliveryFailures:number
  sql:SqlSample
  usage:{
    sample:number
    grants:number
    attempts:number
    failures:number
    commits:number
    replays:number
    peakPending:number
    intentBytes:number
    versionBytes:number
    receiptBytes:number
    linkChanges:number
    historyReads:number
    historyRows:number
    alarms:number
    sends:number
    sendRows:number
    sendErrors:number
  }
  ingress:{seen:number,colo:string|null}
  egress:Egress|null
}

export interface Snapshot extends Sample {
  id:string
  registrySql:SqlSample|null
}

type SqlDelta = Pick<SqlSample,'statements'|'errors'|'rowsRead'|'rowsWritten'> & {databaseGrowthBytes:number}
type UsageDelta = Omit<Sample['usage'],'peakPending'>

function count(n:number) {
  if (!Number.isSafeInteger(n) || n<0) throw Error('invalid_telemetry_counter')
  return n
}
const delta = (a:number,b:number)=>count(count(b)-count(a))

function sqlDelta(a:SqlSample,b:SqlSample):SqlDelta {
  if (!a.instance || a.instance!==b.instance || a.since!==b.since) throw Error('telemetry_instance_mismatch')
  return {statements:delta(a.statements,b.statements),errors:delta(a.errors,b.errors),
    rowsRead:delta(a.rowsRead,b.rowsRead),rowsWritten:delta(a.rowsWritten,b.rowsWritten),
    databaseGrowthBytes:count(b.databaseBytes)-count(a.databaseBytes)}
}

const physical = ({committed:h}:Snapshot) =>
  JSON.stringify([h.tenant,h.env,h.ns,h.branch,h.variant,h.owner,h.gen,h.epoch,h.obj])

/**
 * A trial uses two complete, non-overlapping collections from the same roster.
 * Owner SQL sums once per physical DO. The registry is shared, so bracket its
 * cumulative counters only once even when samples arrived out of order.
 * A gap in wake-local evidence is not zero usage.
 */
export function summarizeTrial(before:Snapshot[],after:Snapshot[]) {
  const previous = new Map(before.map(s=>[physical(s),s]))
  if (!before.length || before.length!==after.length || previous.size!==before.length ||
      new Set(after.map(physical)).size!==after.length) throw Error('invalid_telemetry_roster')
  const issues = new Set<string>()
  const ownerSql:SqlDelta = {statements:0,errors:0,rowsRead:0,rowsWritten:0,databaseGrowthBytes:0}
  const usage:UsageDelta = {sample:0,grants:0,attempts:0,failures:0,commits:0,replays:0,
    intentBytes:0,versionBytes:0,receiptBytes:0,linkChanges:0,historyReads:0,historyRows:0,
    alarms:0,sends:0,sendRows:0,sendErrors:0}
  let receipts=0, pendingBefore=0, pendingAfter=0, oldestObservedMs=0, peakPendingPerWake=0
  for (const end of after) {
    const start = previous.get(physical(end))
    if (!start) throw Error('invalid_telemetry_roster')
    const added = delta(start.receipts,end.receipts)
    if (BigInt(end.committed.seq)-BigInt(start.committed.seq)!==BigInt(added)) throw Error('invalid_telemetry_receipts')
    receipts=count(receipts+added)
    pendingBefore=count(pendingBefore+count(start.pending))
    pendingAfter=count(pendingAfter+count(end.pending))
    oldestObservedMs=Math.max(oldestObservedMs,count(start.oldestPendingMs),count(end.oldestPendingMs))
    peakPendingPerWake=Math.max(peakPendingPerWake,count(start.usage.peakPending),count(end.usage.peakPending))
    if (start.sql.instance!==end.sql.instance) {
      issues.add('owner_restarted')
      continue
    }
    if (start.usage.sample>=end.usage.sample) throw Error('overlapping_telemetry')
    if (delta(start.usage.commits,end.usage.commits)!==added) throw Error('invalid_telemetry_receipts')
    const change = sqlDelta(start.sql,end.sql)
    for (const key of Object.keys(change) as (keyof SqlDelta)[]) {
      ownerSql[key]+=change[key]
      if (!Number.isSafeInteger(ownerSql[key])) throw Error('invalid_telemetry_counter')
    }
    for (const key of Object.keys(usage) as (keyof UsageDelta)[]) {
      usage[key]=count(usage[key]+delta(start.usage[key],end.usage[key]))
    }
  }
  let registrySql:SqlDelta|null = null
  const registry = [...before,...after].map(s=>s.registrySql)
  if (registry.some(s=>!s)) issues.add('registry_unavailable')
  else if (new Set(registry.map(s=>s!.instance)).size>1) issues.add('registry_restarted')
  else {
    const sorted = (samples:Snapshot[])=>samples.map(s=>s.registrySql!).sort((a,b)=>a.statements-b.statements)
    const first = sorted(before), last = sorted(after)
    if (first.at(-1)!.statements>=last[0].statements) throw Error('overlapping_telemetry')
    const order = [...first,...last]
    for (let i=1;i<order.length;i++) sqlDelta(order[i-1],order[i])
    registrySql=sqlDelta(first[0],last.at(-1)!)
  }
  return {complete:!issues.size,issues:[...issues],owners:after.length,
    ownerSql:issues.has('owner_restarted')?null:ownerSql,registrySql,
    usage:issues.has('owner_restarted')?null:usage,receipts,pendingBefore,pendingAfter,oldestObservedMs,peakPendingPerWake}
}
