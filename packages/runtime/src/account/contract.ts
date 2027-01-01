import {canonical, sha256, type Version} from 'digital-objects/durable-contract'

/** Who the account belongs to. Callers derive it from a verified key. */
export interface At { tenant:string, env:string, ns:string, account:string }
export interface Line { meter:string, amount:string }
export type Period = 'hour'|'day'|'month'|'none'

export interface Bodies {
  putGrant: {id:string, grant:string, operations:string[], expiresAt:number|null}
  revokeGrant: {id:string, grant:string}
  setMeter: {id:string, meter:string, period:Period, limit:string, from?:number, expiresAt?:number}
  credit: {id:string, meter:string, amount:string}
  reserve: {id:string, attempt:string, grant:string, operation:string, anyOf:Line[][], ttlMs:number, requestHash:string}
  commit: {id:string, attempt:string, lines:Line[], resultHash:string, result?:string}
  release: {id:string, attempt:string, reason:string}
  read: Record<string,never>
  history: {after:string, limit:number}
  copied: {through:string, digest:string}
  export: {epoch:number, after:string, limit:number}
  import: {epoch:number, rows:Version[], results:Result[]}
  move: {epoch:number, expect?:Cut}
  discard: {epoch:number}
  check: {epoch:number}
}
export type Call = keyof Bodies
export const changes = ['putGrant','revokeGrant','setMeter','credit','reserve','commit','release'] as const
export type Change = typeof changes[number]
export interface Result { id:string, result:string }

export interface Receipt extends At {
  epoch:number, seq:string, digest:string, call:string, id:string, inputHash:string
}
export interface CommitReceipt extends Receipt {
  operation:string, grant:string, lines:Line[], resultHash:string, at:number
}
/** A position in one epoch's journal. */
export type Cut = {epoch:number, seq:string, digest:string}
/** Accepted entries that are missing. Null when the storage that held them is gone, so nobody can count them. */
export type Lost = {count:number|null, from:string, through:string|null}
/** What an epoch's first entry records: where it starts, and any loss the operator accepted. */
export type Start = {from:Cut, original?:Cut, lost?:Lost}
export type Refused = {ok:false, reason:string, retryAfterMs?:number, epoch?:number, head?:Cut, copy?:Cut, lost?:Lost}
export type Answer = Refused | {
  ok:true, replayed:boolean, state:string, receipt:Receipt
  lines?:Line[], expiresAt?:number, commit?:CommitReceipt, result?:string|null
}

/** Nothing was changed. Any other error leaves the outcome unknown. */
export class Refusal extends Error {
  readonly answer:Refused
  constructor(reason:string, extra:Omit<Refused,'ok'|'reason'>={}) {
    super(reason)
    this.answer={ok:false,reason,...extra}
  }
}
export function refuse(reason:string, extra?:Omit<Refused,'ok'|'reason'>):never { throw new Refusal(reason,extra) }

const roles = {
  use: ['reserve','commit','release','read'],
  manage: ['putGrant','revokeGrant','setMeter','credit','history','copied'],
  operate: ['export','import','move','discard','check'],
}
export interface Principal { env:string, caller:string, role:keyof typeof roles, tenants?:string[] }
export function permits({role}:Principal, call:Call) {
  return roles.use.includes(call) || (role!=='use' && roles.manage.includes(call)) ||
    (role==='operate' && roles.operate.includes(call))
}

// Validation. Every field is named here. Anything else is refused.
type Check = (value:unknown)=>boolean
const encoder = new TextEncoder()
export const bytes = (text:string) => encoder.encode(text).length
export const label:Check = v => typeof v==='string' && v.length>0 && v.length<=256 &&
  // eslint-disable-next-line no-control-regex -- labels exclude control codes and unpaired surrogates
  !/[\u0000-\u001f\u007f]|[\uD800-\uDFFF]/u.test(v)
const int = (min:number, max:number):Check => v => Number.isSafeInteger(v) && (v as number)>=min && (v as number)<=max
const time = int(0,Date.UTC(9999,0))
const hash:Check = v => typeof v==='string' && /^[a-f0-9]{64}$/.test(v)
const amount:Check = v => typeof v==='string' && /^(0|[1-9]\d{0,37})$/.test(v)
const sequence:Check = v => typeof v==='string' && /^(0|[1-9]\d{0,14})$/.test(v)
const cursor:Check = v => typeof v==='string' && /^(0|[1-9]\d{0,14}):(0|[1-9]\d{0,14})$/.test(v)
const list = (item:Check, min:number, max:number):Check => v =>
  Array.isArray(v) && v.length>=min && v.length<=max && Array.from(v).every(item)
const optional = (check:Check):Check => v => v===undefined || check(v)

export function shape(value:unknown, fields:Record<string,Check>):boolean {
  return !!value && typeof value==='object' && !Array.isArray(value) &&
    Object.keys(value).every(k=>Object.hasOwn(fields,k)) &&
    Object.entries(fields).every(([k,check])=>check(Object.hasOwn(value,k) ? (value as Record<string,unknown>)[k] : undefined))
}
const lines = (min:number):Check => v => list(l=>shape(l,{meter:label,amount}),min,4)(v) &&
  new Set((v as Line[]).map(l=>l.meter)).size===(v as Line[]).length
const text:Check = v => typeof v==='string' && !/[\uD800-\uDFFF]/u.test(v) && bytes(v)<=64*1024
const epoch = int(1,2**31)
const page = {after:cursor,limit:int(1,1000)}
const action = {id:label,attempt:label}

const bodies:Record<Call,Record<string,Check>> = {
  putGrant: {id:label,grant:label,operations:list(label,0,256),expiresAt:v=>v===null || time(v)},
  revokeGrant: {id:label,grant:label},
  setMeter: {id:label,meter:label,period:v=>['hour','day','month','none'].includes(v as string),limit:amount,
    from:optional(time),expiresAt:optional(time)},
  credit: {id:label,meter:label,amount},
  reserve: {...action,grant:label,operation:label,anyOf:list(lines(1),1,8),ttlMs:int(1,3_600_000),requestHash:hash},
  commit: {...action,lines:lines(0),resultHash:hash,result:optional(text)},
  release: {...action,reason:label},
  read: {},
  history: page,
  copied: {through:cursor,digest:hash},
  export: {epoch,...page},
  import: {epoch:int(2,2**31),rows:list(v=>!!v && typeof v==='object',0,1000),
    results:list(v=>shape(v,{id:label,result:text}),0,1000)},
  move: {epoch,expect:optional(v=>shape(v,{epoch,seq:sequence,digest:hash}))},
  discard: {epoch:int(2,2**31)},
  check: {epoch},
}

export function validCall(call:unknown):call is Call { return typeof call==='string' && Object.hasOwn(bodies,call) }
export function validAt(at:unknown):at is At {
  return shape(at,{tenant:label,env:label,ns:v=>label(v) && !/[\s\\?#@]/u.test(v as string),account:label})
}
export function validBody<C extends Call>(call:C, body:unknown):body is Bodies[C] {
  if (!shape(body,bodies[call])) return false
  if (call==='setMeter') return (body as Bodies['setMeter']).from===undefined || (body as Bodies['setMeter']).period==='month'
  if (call==='commit') {
    const {result,resultHash}=body as Bodies['commit']
    return result===undefined || sha256(result)===resultHash
  }
  return true
}
export function validPrincipal(value:unknown):value is Principal {
  return shape(value,{env:label,caller:label,role:v=>typeof v==='string' && Object.hasOwn(roles,v),
    tenants:optional(list(label,1,1000))})
}

/** JSON keeps the parts apart, whatever characters a name contains. */
export function objectName({tenant,env,ns,account}:At, epoch:number) {
  return JSON.stringify(['account',tenant,env,ns,account,epoch])
}

/** The journal's copy of a body. Fields left undefined, and the result, are not part of it. */
export function inputOf(body:object):string {
  const {result:_result,...rest}=body as {result?:string}
  return canonical(Object.fromEntries(Object.entries(rest).filter(([,v])=>v!==undefined)))
}
export function receiptOf(row:Version, id:string):Receipt {
  const {tenant,env,ns,owner,epoch,seq,digest,event,data}=row
  return {tenant,env,ns,account:owner,epoch,seq,digest,call:event,id,inputHash:sha256(data)}
}
export const cursorOf = ({epoch,seq}:{epoch:number,seq:string}) => epoch+':'+seq
export function parseCursor(text:string) {
  const [epoch,seq]=text.split(':')
  return {epoch:Number(epoch),seq}
}
