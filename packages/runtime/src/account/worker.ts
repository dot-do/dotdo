import {WorkerEntrypoint} from 'cloudflare:workers'
import {sha256} from 'digital-objects/durable-contract'
import {
  changes, objectName, permits, validAt, validBody, validCall, validPrincipal,
  type Answer, type At, type Bodies, type Call, type Change, type Principal, type Refused,
} from './contract.ts'
import {move} from './move.ts'
import {Account, type Fault} from './object.ts'
export {Account}

export interface Env {
  ACCOUNTS: DurableObjectNamespace<Account>
  /** The one `env` this deployment serves. */
  ACCOUNT_ENV: string
  /** Secret. JSON: {"<sha256 of a bearer key>": {caller, role, tenants}}. Absent: no HTTP access. */
  ACCOUNT_KEYS?: string
  /** Test only. Lets an HTTP caller kill its own account object. Absent: off. */
  FAULT_TEST?: string
}
type Reply<C extends Call> = C extends Change ? Answer : Refused | ({ok:true} & Record<string,any>)

async function serve(env:Env, who:unknown, call:Call, at:unknown, body:unknown, fault?:Fault):Promise<Reply<Call>> {
  if (!validPrincipal(who) || who.env!==env.ACCOUNT_ENV || !permits(who,call)) return {ok:false,reason:'forbidden'}
  if (!validAt(at) || !validBody(call,body)) return {ok:false,reason:'invalid_request'}
  if (at.env!==who.env || (who.tenants && !who.tenants.includes(at.tenant))) return {ok:false,reason:'forbidden'}
  const object=(epoch:number)=>env.ACCOUNTS.getByName(objectName(at,epoch)) as unknown as Account
  switch (call) {
    case 'export': {
      const {epoch,after,limit}=body as Bodies['export']
      return object(epoch).page(at,epoch,after,limit,true)
    }
    case 'import': {
      const {epoch,rows,results}=body as Bodies['import']
      return object(epoch).receive(at,epoch,rows,results)
    }
    case 'check': {
      const {epoch}=body as Bodies['check']
      for (let step=0;;step++) {
        const answer=await object(epoch).check(at,epoch)
        if (!answer.ok || answer.done || step===99) return answer
      }
    }
    case 'discard': {
      const {epoch}=body as Bodies['discard']
      return object(epoch).discard(at,epoch)
    }
    case 'move': {
      const {epoch,abandon}=body as Bodies['move']
      return move(at,epoch,object(epoch),object(epoch+1),abandon)
    }
  }
  const send=(epoch:number)=>{
    if (call==='read') return object(epoch).read(at,epoch)
    if (call==='history') {
      const {after,limit}=body as Bodies['history']
      return object(epoch).page(at,epoch,after,limit)
    }
    if (call==='copied') return object(epoch).copied(at,epoch,body as Bodies['copied'])
    return object(epoch).change(at,epoch,who.caller,call as Change,body as Bodies[Change],fault)
  }
  for (let epoch=1;;) {
    const reply=await send(epoch)
    if (reply.ok || reply.reason!=='moved') return reply
    if (!(reply.epoch!>epoch)) throw Error('unavailable')
    epoch=reply.epoch!
  }
}

/** For private service bindings. `props` is a Principal set by the binding, never by a request. */
export class Accounts extends WorkerEntrypoint<Env,Principal> {
  async #call<C extends Call>(call:C, at:At, body:Bodies[C]):Promise<Reply<C>> {
    try { return await serve(this.env,this.ctx.props,call,at,body) as Reply<C> }
    catch { throw Error('unavailable') }
  }
  putGrant(at:At, body:Bodies['putGrant']) { return this.#call('putGrant',at,body) }
  revokeGrant(at:At, body:Bodies['revokeGrant']) { return this.#call('revokeGrant',at,body) }
  setMeter(at:At, body:Bodies['setMeter']) { return this.#call('setMeter',at,body) }
  credit(at:At, body:Bodies['credit']) { return this.#call('credit',at,body) }
  reserve(at:At, body:Bodies['reserve']) { return this.#call('reserve',at,body) }
  commit(at:At, body:Bodies['commit']) { return this.#call('commit',at,body) }
  release(at:At, body:Bodies['release']) { return this.#call('release',at,body) }
  read(at:At, body:Bodies['read']={}) { return this.#call('read',at,body) }
  history(at:At, body:Bodies['history']) { return this.#call('history',at,body) }
  copied(at:At, body:Bodies['copied']) { return this.#call('copied',at,body) }
  export(at:At, body:Bodies['export']) { return this.#call('export',at,body) }
  import(at:At, body:Bodies['import']) { return this.#call('import',at,body) }
  move(at:At, body:Bodies['move']) { return this.#call('move',at,body) }
  discard(at:At, body:Bodies['discard']) { return this.#call('discard',at,body) }
  check(at:At, body:Bodies['check']) { return this.#call('check',at,body) }
}

const reply=(status:number,body:object)=>Response.json(body,{status,headers:{'cache-control':'no-store'}})
const no=(status:number,reason:string)=>reply(status,{ok:false,reason})

async function readBody(req:Request, limit:number):Promise<unknown> {
  const reader=req.body?.getReader()
  if (!reader) throw Error('invalid_request')
  const decoder=new TextDecoder('utf-8',{fatal:true})
  let text='',size=0
  for (;;) {
    const {done,value}=await reader.read()
    if (done) return JSON.parse(text+decoder.decode())
    if ((size+=value.length)>limit) {
      void reader.cancel()
      throw Error('too_large')
    }
    text+=decoder.decode(value,{stream:true})
  }
}

function principal(req:Request, env:Env):Principal|undefined {
  const token=req.headers.get('authorization')?.match(/^Bearer ([^ ]{32,256})$/)?.[1]
  if (!token || !env.ACCOUNT_KEYS) return
  const keys=JSON.parse(env.ACCOUNT_KEYS) as Record<string,object>
  const id=sha256(token)
  const who=Object.hasOwn(keys,id) && {...keys[id],env:env.ACCOUNT_ENV}
  // Unlike a binding, an HTTP key must name its tenants.
  return who && validPrincipal(who) && who.tenants ? who : undefined
}

export default {
  async fetch(req:Request, env:Env):Promise<Response> {
    try {
      const who=principal(req,env)
      if (!who) return no(401,'unauthorized')
      const call=new URL(req.url).pathname.match(/^\/v1\/([A-Za-z]+)$/)?.[1]
      if (!validCall(call)) return no(404,'not_found')
      if (req.method!=='POST' || req.headers.get('content-type')!=='application/json') return no(400,'invalid_request')
      if (!permits(who,call)) return no(403,'forbidden')
      const fault=req.headers.get('x-fault') ?? undefined
      if (fault!==undefined && (env.FAULT_TEST!=='on' || !(changes as readonly string[]).includes(call) ||
          !['before-commit','after-commit'].includes(fault))) return no(400,'invalid_request')
      let input
      try { input=await readBody(req,call==='import' ? 16<<20 : 512<<10) }
      catch (error) {
        return error instanceof Error && error.message==='too_large' ? no(413,'too_large') : no(400,'invalid_request')
      }
      if (!input || typeof input!=='object' || Object.keys(input).sort().join()!=='at,body') return no(400,'invalid_request')
      const {at,body}=input as {at:unknown,body:unknown}
      const answer=await serve(env,who,call,at,body,fault as Fault|undefined)
      const reason=answer.ok ? '' : answer.reason
      return reply(reason==='invalid_request' ? 400 : reason==='forbidden' ? 403 : 200,answer)
    } catch { return no(503,'unavailable') }
  },
}
