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
