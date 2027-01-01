import {sha256, type Version} from 'digital-objects/durable-contract'
import {inputOf, receiptOf, refuse, type Answer, type Bodies, type Change, type CommitReceipt, type Line, type Period} from './contract.ts'

/** Each step only adds. `oldest` is the first build that can still run on the data after it. */
export interface Step { sql:string, oldest:number }
export const steps:Step[] = [{oldest:1, sql:`
  CREATE TABLE account_archive(epoch INTEGER NOT NULL, pos INTEGER NOT NULL, digest TEXT NOT NULL, version TEXT NOT NULL,
    PRIMARY KEY(epoch,pos)) WITHOUT ROWID;
  CREATE TABLE account_grants(id TEXT PRIMARY KEY, operations TEXT NOT NULL, expires INTEGER, revoked INTEGER NOT NULL) WITHOUT ROWID;
  CREATE TABLE account_meters(id TEXT PRIMARY KEY, period TEXT NOT NULL, anchor INTEGER, cap TEXT NOT NULL, expires INTEGER) WITHOUT ROWID;
  CREATE TABLE account_usage(meter TEXT NOT NULL, start TEXT NOT NULL, used TEXT NOT NULL, PRIMARY KEY(meter,start)) WITHOUT ROWID;
  CREATE TABLE account_actions(id TEXT PRIMARY KEY, call TEXT NOT NULL, input TEXT NOT NULL, attempt TEXT, receipt TEXT NOT NULL) WITHOUT ROWID;
  CREATE TABLE account_attempts(id TEXT NOT NULL, attempt TEXT NOT NULL, permit TEXT NOT NULL, operation TEXT NOT NULL,
    state TEXT NOT NULL, expires INTEGER NOT NULL, lines TEXT NOT NULL, receipt TEXT NOT NULL, ended TEXT,
    PRIMARY KEY(id,attempt)) WITHOUT ROWID;
  CREATE INDEX account_open ON account_attempts(expires) WHERE state='held';
  CREATE TABLE account_results(id TEXT PRIMARY KEY, result TEXT NOT NULL, at INTEGER NOT NULL) WITHOUT ROWID;
  CREATE INDEX account_results_at ON account_results(at);
`}]
// Everything here is a function of the journal. The archive and results are not.
const derived = ['grants','meters','usage','actions','attempts']

type Grant = {id:string, operations:string, expires:number|null, revoked:number}
type Meter = {id:string, period:Period, anchor:number|null, cap:string, expires:number|null}
type Action = {id:string, call:string, input:string, attempt:string|null, receipt:string}
type Attempt = {id:string, attempt:string, permit:string, operation:string, state:string, expires:number, lines:string,
  receipt:string, ended:string|null}
type Held = Line & {start:string}

/** Start of the period containing `now`, or '' for a meter without one. */
export function startOf(period:Period, anchor:number|null, now:number):string {
  if (period==='none') return ''
  const date=new Date(now), y=date.getUTCFullYear(), m=date.getUTCMonth()
  if (anchor!==null) {
    const from=new Date(anchor)
    // Always from the original day. February must not shorten March.
    const at=(n:number)=>{
      const month=from.getUTCMonth()+n
      const last=new Date(Date.UTC(from.getUTCFullYear(),month+1,0)).getUTCDate()
      return Date.UTC(from.getUTCFullYear(),month,Math.min(from.getUTCDate(),last))+anchor%86_400_000
    }
    const n=(y-from.getUTCFullYear())*12+m-from.getUTCMonth()
    return new Date(at(Math.max(0,at(n)>now ? n-1 : n))).toISOString()
  }
  return new Date(Date.UTC(y,m,period==='month' ? 1 : date.getUTCDate(),period==='hour' ? date.getUTCHours() : 0)).toISOString()
}

/**
 * Balances and permissions derived from the journal. `run` decides one call.
 * Without a row it can only answer from what is already settled, and returns
 * null when the call needs a journal entry. With a row it also writes, inside
 * the owner's transaction, using only the row, its time and earlier rows.
 */
export class Ledger {
  readonly #sql:SqlStorage
  constructor(sql:SqlStorage) { this.#sql=sql }

  #one<T>(query:string, ...args:SqlStorageValue[]):T|undefined {
    return this.#sql.exec(query,...args).toArray()[0] as T|undefined
  }
  #action(id:string) { return this.#one<Action>('SELECT * FROM account_actions WHERE id=?',id) }
  #attempt(id:string, attempt:string|null) {
    return this.#one<Attempt>('SELECT * FROM account_attempts WHERE id=? AND attempt=?',id,attempt)
  }
  #open(now:number) {
    return this.#sql.exec("SELECT * FROM account_attempts WHERE state='held' AND expires>? ORDER BY expires,id",now)
      .toArray() as unknown as Attempt[]
  }
  #used(meter:string, start:string) {
    return BigInt(this.#one<{used:string}>('SELECT used FROM account_usage WHERE meter=? AND start=?',meter,start)?.used ?? 0)
  }
  #held(open:Attempt[]) {
    const held=new Map<string,bigint>()
    for (const {lines} of open) for (const {meter,start,amount} of JSON.parse(lines) as Held[]) {
      const key=JSON.stringify([meter,start])
      held.set(key,(held.get(key) ?? 0n)+BigInt(amount))
    }
    return (meter:string,start:string)=>held.get(JSON.stringify([meter,start])) ?? 0n
  }

  run(call:Change, body:Bodies[Change], now:number, row?:Version, result?:string):Answer|null {
    switch (call) {
      case 'reserve': return this.#reserve(body as Bodies['reserve'],now,row)
      case 'commit': return this.#commit(body as Bodies['commit'],now,row,result)
      case 'release': return this.#release(body as Bodies['release'],row)
      case 'putGrant': case 'revokeGrant': case 'setMeter': case 'credit': return this.#once(call,body,now,row)
      default: throw Error('unknown_event')
    }
  }

  #once(call:Change, body:Bodies[Change], now:number, row?:Version):Answer|null {
    const prior=this.#action(body.id), input=sha256(inputOf(body))
    if (prior) {
      if (prior.call!==call || prior.input!==input) refuse('id_reused')
      return {ok:true,replayed:true,state:'applied',receipt:JSON.parse(prior.receipt)}
    }
    if (!row) return null
    if (call==='putGrant') {
      const {grant,operations,expiresAt}=body as Bodies['putGrant']
      if (this.#one<Grant>('SELECT * FROM account_grants WHERE id=?',grant)?.revoked) refuse('grant_revoked')
      this.#sql.exec('INSERT OR REPLACE INTO account_grants(id,operations,expires,revoked) VALUES(?,?,?,0)',
        grant,JSON.stringify(operations),expiresAt)
    } else if (call==='revokeGrant') {
      const {grant}=body as Bodies['revokeGrant']
      this.#sql.exec(`INSERT INTO account_grants(id,operations,expires,revoked) VALUES(?,'[]',NULL,1)
        ON CONFLICT(id) DO UPDATE SET revoked=1`,grant)
      this.#sql.exec("UPDATE account_attempts SET state='revoked' WHERE state='held' AND expires>? AND permit=?",now,grant)
    } else if (call==='setMeter') {
      const {meter,period,limit,from=null,expiresAt=null}=body as Bodies['setMeter']
      const old=this.#meter(meter)
      // Another period would start counting from zero.
      if (old && (old.period!==period || old.anchor!==from)) refuse('period_fixed')
      this.#sql.exec('INSERT OR REPLACE INTO account_meters(id,period,anchor,cap,expires) VALUES(?,?,?,?,?)',
        meter,period,from,limit,expiresAt)
    } else {
      const {meter,amount}=body as Bodies['credit'], old=this.#meter(meter)
      if (old?.period!=='none') refuse('no_meter')
      this.#sql.exec('UPDATE account_meters SET cap=? WHERE id=?',(BigInt(old.cap)+BigInt(amount)).toString(),meter)
    }
    const receipt=receiptOf(row,body.id)
    this.#sql.exec('INSERT INTO account_actions(id,call,input,receipt) VALUES(?,?,?,?)',body.id,call,input,JSON.stringify(receipt))
    return {ok:true,replayed:false,state:'applied',receipt}
  }

  #meter(id:string) { return this.#one<Meter>('SELECT * FROM account_meters WHERE id=?',id) }

  #permit(id:string, now:number):Grant {
    const grant=this.#one<Grant>('SELECT * FROM account_grants WHERE id=?',id) ?? refuse('no_grant')
    if (grant.revoked) refuse('grant_revoked')
    if (grant.expires!==null && grant.expires<=now) refuse('grant_expired')
    return grant
  }

  // The state stays 'held' after expiry, so no alarm is needed to free a hold.
  #ending({state}:Attempt):string {
    return state==='released' ? 'already_released' : state==='revoked' ? 'grant_revoked' : 'hold_expired'
  }

  #reserve(body:Bodies['reserve'], now:number, row?:Version):Answer|null {
    const {id,attempt,operation}=body
    const permit=this.#permit(body.grant,now)
    if (!JSON.parse(permit.operations).includes(operation)) refuse('not_allowed')
    const input=JSON.stringify([operation,body.requestHash])
    const prior=this.#action(id)
    if (prior) {
      if (prior.call!=='reserve' || prior.input!==input) refuse('id_reused')
      const latest=this.#attempt(id,prior.attempt)!
      if (latest.state==='committed') return this.#reserved(latest,true)
      if (latest.state==='held' && latest.expires>now) {
        if (latest.attempt!==attempt) refuse('in_progress',{retryAfterMs:latest.expires-now})
        return this.#reserved(latest,true)
      }
      const own=this.#attempt(id,attempt)
      if (own) refuse(this.#ending(own))
    }
    if (!row) return null
    const lines=this.#choose(body.anyOf,now)
    const receipt=JSON.stringify(receiptOf(row,id))
    this.#sql.exec(`INSERT INTO account_attempts(id,attempt,permit,operation,state,expires,lines,receipt)
      VALUES(?,?,?,?,'held',?,?,?)`,id,attempt,body.grant,operation,now+body.ttlMs,JSON.stringify(lines),receipt)
    this.#sql.exec('INSERT OR REPLACE INTO account_actions(id,call,input,attempt,receipt) VALUES(?,?,?,?,?)',
      id,'reserve',input,attempt,receipt)
    return this.#reserved(this.#attempt(id,attempt)!,false)
  }

  #choose(anyOf:Line[][], now:number):Held[] {
    const held=this.#held(this.#open(now))
    let usable=false
    for (const lines of anyOf) {
      const meters=lines.map(l=>this.#meter(l.meter))
      if (meters.some(m=>!m || (m.expires!==null && m.expires<=now))) continue
      usable=true
      const chosen=lines.map((l,i)=>({...l,start:startOf(meters[i]!.period,meters[i]!.anchor,now)}))
      if (chosen.every((l,i)=>this.#used(l.meter,l.start)+held(l.meter,l.start)+BigInt(l.amount)<=BigInt(meters[i]!.cap))) return chosen
    }
    return refuse(usable ? 'over_limit' : 'no_meter')
  }

  #reserved(own:Attempt, replayed:boolean):Answer {
    const lines=(JSON.parse(own.lines) as Held[]).map(({meter,amount})=>({meter,amount}))
    const answer={ok:true as const,replayed,state:own.state,receipt:JSON.parse(own.receipt),lines,expiresAt:own.expires}
    if (own.state!=='committed') return answer
    const kept=this.#one<{result:string}>('SELECT result FROM account_results WHERE id=?',own.id)
    return {...answer,commit:JSON.parse(own.ended!),result:kept?.result ?? null}
  }

  #commit(body:Bodies['commit'], now:number, row?:Version, result?:string):Answer|null {
    const own=this.#attempt(body.id,body.attempt) ?? refuse('no_reservation')
    if (own.state==='committed') return this.#again(own,body)
    if (own.state!=='held' || own.expires<=now) refuse(this.#ending(own))
    this.#permit(own.permit,now)
    const held=JSON.parse(own.lines) as Held[]
    const actual=new Map(body.lines.map(l=>[l.meter,l.amount]))
    if (actual.size!==held.length || held.some(l=>!actual.has(l.meter))) refuse('wrong_meters')
    if (held.some(l=>BigInt(actual.get(l.meter)!)>BigInt(l.amount))) refuse('over_hold')
    if (!row) return null
    const lines=held.map(({meter})=>({meter,amount:actual.get(meter)!}))
    for (const {meter,start} of held) {
      this.#sql.exec('INSERT OR REPLACE INTO account_usage(meter,start,used) VALUES(?,?,?)',
        meter,start,(this.#used(meter,start)+BigInt(actual.get(meter)!)).toString())
    }
    const receipt:CommitReceipt={...receiptOf(row,body.id),operation:own.operation,grant:own.permit,lines,
      resultHash:body.resultHash,at:now}
    this.#end(own,'committed',receipt)
    if (result!==undefined) this.#sql.exec('INSERT INTO account_results(id,result,at) VALUES(?,?,?)',body.id,result,now)
    return {ok:true,replayed:false,state:'committed',receipt}
  }

  #release(body:Bodies['release'], row?:Version):Answer|null {
    const own=this.#attempt(body.id,body.attempt) ?? refuse('no_reservation')
    if (own.state==='released') return this.#again(own,body)
    if (this.#attempt(body.id,this.#action(body.id)!.attempt)!.state==='committed') refuse('already_committed')
    if (!row) return null
    const receipt=receiptOf(row,body.id)
    this.#end(own,'released',receipt)
    return {ok:true,replayed:false,state:'released',receipt}
  }

  #end(own:Attempt, state:string, receipt:object) {
    this.#sql.exec('UPDATE account_attempts SET state=?,ended=? WHERE id=? AND attempt=?',
      state,JSON.stringify(receipt),own.id,own.attempt)
  }
  #again(own:Attempt, body:Bodies['commit']|Bodies['release']):Answer {
    const receipt=JSON.parse(own.ended!)
    if (receipt.inputHash!==sha256(inputOf(body))) refuse('id_reused')
    return {ok:true,replayed:true,state:own.state,receipt}
  }

  read(now:number) {
    const open=this.#open(now), held=this.#held(open)
    const meters=(this.#sql.exec('SELECT * FROM account_meters ORDER BY id').toArray() as unknown as Meter[]).map(m=>{
      const start=startOf(m.period,m.anchor,now)
      return {meter:m.id,period:m.period,...(m.anchor!==null && {from:m.anchor}),limit:m.cap,expiresAt:m.expires,start:m.period==='none' ? null : Date.parse(start),
        used:this.#used(m.id,start).toString(),held:held(m.id,start).toString()}
    })
    const grants=(this.#sql.exec('SELECT * FROM account_grants ORDER BY id').toArray() as unknown as Grant[]).map(g=>({
      grant:g.id,operations:JSON.parse(g.operations) as string[],expiresAt:g.expires,revoked:!!g.revoked}))
    const holds=open.slice(0,1000).map(a=>({id:a.id,attempt:a.attempt,grant:a.permit,operation:a.operation,expiresAt:a.expires,
      lines:(JSON.parse(a.lines) as Held[]).map(({meter,amount})=>({meter,amount}))}))
    return {meters,grants,holds,openHolds:open.length}
  }

  /** One hash per derived table, for comparing two copies of an account. */
  digests(hash:()=>{update(text:string):unknown, digest(as:'hex'):string}) {
    return Object.fromEntries(derived.map(name=>{
      const sum=hash()
      // WITHOUT ROWID tables are stored, and read here, in primary key order.
      for (const row of this.#sql.exec('SELECT * FROM account_'+name)) sum.update(JSON.stringify(row)+'\n')
      return [name,sum.digest('hex')]
    }))
  }
  clear() { for (const name of derived) this.#sql.exec('DELETE FROM account_'+name) }
}
