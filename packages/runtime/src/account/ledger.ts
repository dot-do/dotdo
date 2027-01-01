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
`},
// What open holds add up to, and which holds are in that sum, by expiry. Both are
// recounted after a build that does not know them has run, so it still can.
{oldest:1, sql:`
  CREATE TABLE account_held(meter TEXT NOT NULL, start TEXT NOT NULL, amount TEXT NOT NULL, PRIMARY KEY(meter,start)) WITHOUT ROWID;
  CREATE TABLE account_counted(expires INTEGER NOT NULL, id TEXT NOT NULL, attempt TEXT NOT NULL,
    PRIMARY KEY(expires,id,attempt)) WITHOUT ROWID;
`}]
/** These are a function of the journal. Listed with their primary keys. */
export const derived:[string,string[],number][] = [['grants',['id'],25],['meters',['id'],250],['usage',['meter','start'],250],
  ['actions',['id'],250],['attempts',['id','attempt'],250]]
const maxOpen = 1000
const maxAmount = 10n**38n-1n

/** The journal entry behind a change. `replaying` is set when it was accepted before. */
export interface Entry { row:Version, result?:string, replaying?:boolean }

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
  readonly #sql:Pick<SqlStorage,'exec'>
  /** Another prefix gives a second, separate set of the same tables. */
  constructor(sql:SqlStorage, prefix='account_') {
    this.#sql=prefix==='account_' ? sql : {exec:(query,...args)=>sql.exec(query.replaceAll('account_',prefix),...args)}
  }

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

  run(call:Change, body:Bodies[Change], now:number, entry?:Entry):Answer|null {
    switch (call) {
      case 'reserve': return this.#reserve(body as Bodies['reserve'],now,entry)
      case 'commit': return this.#commit(body as Bodies['commit'],now,entry)
      case 'release': return this.#release(body as Bodies['release'],entry)
      case 'putGrant': case 'revokeGrant': case 'setMeter': case 'credit': return this.#once(call,body,now,entry)
      default: throw Error('unknown_event')
    }
  }

  #once(call:Change, body:Bodies[Change], now:number, entry?:Entry):Answer|null {
    const prior=this.#action(body.id), input=sha256(inputOf(body))
    if (prior) {
      if (prior.call!==call || prior.input!==input) refuse('id_reused')
      return {ok:true,replayed:true,state:'applied',receipt:JSON.parse(prior.receipt)}
    }
    if (!entry) return null
    if (call==='putGrant') {
      const {grant,operations,expiresAt}=body as Bodies['putGrant']
      if (this.#one<Grant>('SELECT * FROM account_grants WHERE id=?',grant)?.revoked) refuse('grant_revoked')
      this.#sql.exec('INSERT OR REPLACE INTO account_grants(id,operations,expires,revoked) VALUES(?,?,?,0)',
        grant,JSON.stringify(operations),expiresAt)
    } else if (call==='revokeGrant') {
      const {grant}=body as Bodies['revokeGrant']
      this.#sql.exec(`INSERT INTO account_grants(id,operations,expires,revoked) VALUES(?,'[]',NULL,1)
        ON CONFLICT(id) DO UPDATE SET revoked=1`,grant)
      for (const own of this.#open(now)) if (own.permit===grant) this.#end(own,'revoked')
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
      const limit=BigInt(old.cap)+BigInt(amount)
      if (!entry.replaying) {
        if (old.expires!==null && old.expires<=now) refuse('no_meter')
        if (limit>maxAmount) refuse('invalid_request')
      }
      this.#sql.exec('UPDATE account_meters SET cap=? WHERE id=?',limit.toString(),meter)
    }
    const receipt=receiptOf(entry.row,body.id)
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
    return state==='released' ? 'already_released' : state==='revoked' ? 'grant_revoked' :
      state==='lapsed' ? 'grant_expired' : 'hold_expired'
  }

  #reserve(body:Bodies['reserve'], now:number, entry?:Entry):Answer|null {
    const {id,attempt,operation}=body
    const permit=this.#permit(body.grant,now)
    if (!JSON.parse(permit.operations).includes(operation)) refuse('not_allowed')
    const input=JSON.stringify([operation,body.requestHash])
    const prior=this.#action(id)
    let lapsed:Attempt|undefined
    if (prior) {
      if (prior.call!=='reserve' || prior.input!==input) refuse('id_reused')
      const latest=this.#attempt(id,prior.attempt)!
      if (latest.state==='committed') return this.#reserved(latest,true)
      if (latest.state==='held' && latest.expires>now) {
        if (latest.attempt===attempt) return this.#reserved(latest,true)
        // Nobody can commit a hold whose grant has expired, so a new attempt need not wait for it.
        const {expires}=this.#one<Grant>('SELECT * FROM account_grants WHERE id=?',latest.permit)!
        if (expires===null || expires>now) refuse('in_progress',{retryAfterMs:latest.expires-now})
        lapsed=latest
      }
      const own=this.#attempt(id,attempt)
      if (own) refuse(this.#ending(own))
    }
    if (!entry) return null
    // Ended for good: a grant renewed later must not revive it beside the new hold.
    if (lapsed) this.#end(lapsed,'lapsed')
    this.sweep(now)
    if (!entry.replaying && this.#one<{n:number}>('SELECT count(*) AS n FROM account_counted')!.n>=maxOpen) refuse('too_many_open')
    const lines=this.#choose(body.anyOf,now)
    const receipt=JSON.stringify(receiptOf(entry.row,id))
    this.#sql.exec(`INSERT INTO account_attempts(id,attempt,permit,operation,state,expires,lines,receipt)
      VALUES(?,?,?,?,'held',?,?,?)`,id,attempt,body.grant,operation,now+body.ttlMs,JSON.stringify(lines),receipt)
    this.#sql.exec('INSERT OR REPLACE INTO account_actions(id,call,input,attempt,receipt) VALUES(?,?,?,?,?)',
      id,'reserve',input,attempt,receipt)
    const own=this.#attempt(id,attempt)!
    this.#count(own)
    return this.#reserved(own,false)
  }

  #choose(anyOf:Line[][], now:number):Held[] {
    const held=(meter:string,start:string)=>
      BigInt(this.#one<{amount:string}>('SELECT amount FROM account_held WHERE meter=? AND start=?',meter,start)?.amount ?? 0)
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

  #commit(body:Bodies['commit'], now:number, entry?:Entry):Answer|null {
    const own=this.#attempt(body.id,body.attempt) ?? refuse('no_reservation')
    if (own.state==='committed') return this.#again(own,body)
    if (own.state!=='held' || own.expires<=now) refuse(this.#ending(own))
    this.#permit(own.permit,now)
    const held=JSON.parse(own.lines) as Held[]
    const actual=new Map(body.lines.map(l=>[l.meter,l.amount]))
    if (actual.size!==held.length || held.some(l=>!actual.has(l.meter))) refuse('wrong_meters')
    if (held.some(l=>BigInt(actual.get(l.meter)!)>BigInt(l.amount))) refuse('over_hold')
    if (!entry) return null
    const lines=held.map(({meter})=>({meter,amount:actual.get(meter)!}))
    for (const {meter,start} of held) {
      this.#sql.exec('INSERT OR REPLACE INTO account_usage(meter,start,used) VALUES(?,?,?)',
        meter,start,(this.#used(meter,start)+BigInt(actual.get(meter)!)).toString())
    }
    const receipt:CommitReceipt={...receiptOf(entry.row,body.id),operation:own.operation,grant:own.permit,lines,
      resultHash:body.resultHash,at:now}
    this.#end(own,'committed',receipt)
    if (entry.result!==undefined) this.keep(body.id,entry.result,now)
    return {ok:true,replayed:false,state:'committed',receipt}
  }

  #release(body:Bodies['release'], entry?:Entry):Answer|null {
    const own=this.#attempt(body.id,body.attempt) ?? refuse('no_reservation')
    if (own.state==='released') return this.#again(own,body)
    if (this.#attempt(body.id,this.#action(body.id)!.attempt)!.state==='committed') refuse('already_committed')
    if (!entry) return null
    const receipt=receiptOf(entry.row,body.id)
    this.#end(own,'released',receipt)
    return {ok:true,replayed:false,state:'released',receipt}
  }

  #end(own:Attempt, state:string, receipt?:object) {
    this.#uncount(own)
    this.#sql.exec('UPDATE account_attempts SET state=?,ended=? WHERE id=? AND attempt=?',
      state,receipt ? JSON.stringify(receipt) : null,own.id,own.attempt)
  }
  keep(id:string, result:string, at:number) {
    this.#sql.exec('INSERT OR IGNORE INTO account_results(id,result,at) VALUES(?,?,?)',id,result,at)
  }

  // Running totals. A hold is in account_counted exactly while it is in account_held.
  #count(own:Attempt) {
    this.#sql.exec('INSERT INTO account_counted(expires,id,attempt) VALUES(?,?,?)',own.expires,own.id,own.attempt)
    this.#add(own,1n)
  }
  #uncount(own:Attempt) {
    if (this.#sql.exec('DELETE FROM account_counted WHERE expires=? AND id=? AND attempt=? RETURNING id',
      own.expires,own.id,own.attempt).toArray().length) this.#add(own,-1n)
  }
  #add(own:Attempt, sign:bigint) {
    for (const {meter,start,amount} of JSON.parse(own.lines) as Held[]) {
      const prior=this.#one<{amount:string}>('SELECT amount FROM account_held WHERE meter=? AND start=?',meter,start)?.amount ?? 0
      const total=BigInt(prior)+sign*BigInt(amount)
      if (total) this.#sql.exec('INSERT OR REPLACE INTO account_held(meter,start,amount) VALUES(?,?,?)',meter,start,total.toString())
      else this.#sql.exec('DELETE FROM account_held WHERE meter=? AND start=?',meter,start)
    }
  }
  stale(now:number) { return !!this.#one('SELECT 1 AS x FROM account_counted WHERE expires<=? LIMIT 1',now) }
  /** Take expired holds out of the totals, once each. Their attempts are not changed. */
  sweep(now:number) {
    for (const {id,attempt} of this.#sql.exec('SELECT id,attempt FROM account_counted WHERE expires<=?',now).toArray()) {
      this.#uncount(this.#attempt(id as string,attempt as string)!)
    }
  }
  recount(now:number) {
    this.#sql.exec('DELETE FROM account_held')
    this.#sql.exec('DELETE FROM account_counted')
    for (const own of this.#open(now)) this.#count(own)
  }
  /** Do the totals, less what has expired, equal the open holds themselves? */
  counts(now:number):boolean {
    const total=new Map<string,bigint>()
    for (const {meter,start,amount} of this.#sql.exec('SELECT * FROM account_held').toArray()) {
      total.set(JSON.stringify([meter,start]),BigInt(amount as string))
    }
    const add=(own:Attempt, sign:bigint)=>{
      for (const {meter,start,amount} of JSON.parse(own.lines) as Held[]) {
        const key=JSON.stringify([meter,start])
        total.set(key,(total.get(key) ?? 0n)+sign*BigInt(amount))
      }
    }
    for (const {id,attempt} of this.#sql.exec('SELECT id,attempt FROM account_counted WHERE expires<=?',now).toArray()) {
      add(this.#attempt(id as string,attempt as string)!,-1n)
    }
    for (const own of this.#open(now)) add(own,-1n)
    return [...total.values()].every(n=>!n)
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

  /** One page of a derived table, after a primary key. */
  rows(table:number, after:SqlStorageValue[], columns=['*']) {
    const [name,keys,limit]=derived[table], key=keys.join()
    const cursor=this.#sql.exec(`SELECT ${columns.join()} FROM account_${name} ${after.length ? `WHERE (${key})>(${keys.map(()=>'?').join()})` : ''}
      ORDER BY ${key} LIMIT ${limit}`,...after)
    const rows=cursor.toArray()
    return {name,columns:cursor.columnNames,text:JSON.stringify(rows),next:rows.length===limit ? keys.map(k=>rows.at(-1)![k]) : null}
  }
}
