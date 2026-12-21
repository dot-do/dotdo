import {DurableOwner} from 'digital-objects/durable-worker'
import {deliver,sync} from './intake.ts'
import type {Projector} from './projection/distributed.ts'
import type {ProjectionMeter} from './projection/model.ts'
import {querySession} from './projection/session.ts'
import {Projection} from './projection/index.ts'
import {sha256, routeKey, validateHead, type Head, type Route, type Version, type Scope} from 'digital-objects/durable-contract'
import {allowed, validPrincipal, writer, type Definition} from './definition.ts'
import {sampleTelemetry,probeEgress} from './telemetry.ts'
import {restore} from './restore.ts'
import {Registry,registry,resolveOwner,assertWritable} from './registry.ts'
export {Registry}
export interface Env {
  PROJECTORS?: DurableObjectNamespace<Projector>
  REGISTRY: DurableObjectNamespace<Registry>
  OWNERS: DurableObjectNamespace<Owner>
  INDEX: R2Bucket
  DEFINITION: Definition
  COLO_URL?: string
  FAULT_TEST?: string
  ARCHIVE?: Fetcher
  STREAM?: {send(batch:{payload:string}[]):Promise<void>}
}

export class Owner extends DurableOwner<Env> {
  protected override get maxBatchSize() { return this.env.DEFINITION.batch ? 64 : 0 }
  // Private projector RPC. A historical base is useful only after checking
  // that the current SQLite journal contains that exact prefix.
  async changes(route:Route,base:Head,limit:number) {
    if (this.env.DEFINITION.transport!=='journal') throw Error('forbidden')
    if (!Number.isSafeInteger(limit) || limit<1 || limit>128) throw Error('invalid_cursor')
    const versions=await this.history(route,base.seq,limit)
    this.checkCommittedFloor(route,base)
    const encoder=new TextEncoder()
    let bytes=0
    for (const [i,row] of versions.entries()) {
      if ((bytes+=encoder.encode(JSON.stringify(row)).length)>2<<20) {
        if (!i) throw Error('journal_page_budget')
        versions.length=i
        break
      }
    }
    if (versions.length) this.checkCommittedFloor(route,versions.at(-1)!)
    return versions
  }
  async restartFixture(route:Route,instance:string) {
    if (!['preview','local'].includes(this.env.FAULT_TEST??'')) throw Error('forbidden')
    const prior=await this.telemetry(route)
    if (instance!==prior.sql.instance) throw Error('already_restarted')
    // Use only in disposable test deployments, after a separate acknowledged
    // commit. Cloudflare aborts all in-flight requests on this instance.
    this.ctx.abort('restart_fixture')
  }
  async sample(route:Route,egress=false) {
    const sample=await this.telemetry(route)
    return {...sample,egress:egress ? await probeEgress(this.env.COLO_URL) : null}
  }
  protected override async authorize(route: Route) {
    if (Date.now() >= this.env.DEFINITION.expires) throw Error('expired')
    const floor=await registry(this.env).verify(route)
    this.checkCommittedFloor(route,floor)
  }
  // A competing gateway may have raised the registry floor while a receipt
  // was in flight. Verify both positions on the current physical journal.
  confirm(route:Route,observed:Head,candidate:Head) {
    this.checkCommittedFloor(route,observed)
    this.checkCommittedFloor(route,candidate)
  }
  protected override beforeCommit(row: Version) {
    if (this.env.FAULT_TEST && row.event==='test-abort') throw Error('injected_rollback')
  }
  protected override async deliver(_route:Route, rows:Version[]) {
    await deliver(this.env,rows)
  }
}

// An opted-in bundle supplies a trusted Owner subclass with this method.
// The executor's clock is the only work selector accepted by the gateway.
export interface OwnerWake {
  wake(route:Route, through:number, caller:{actor:string,session:string}):
    Promise<{accepted:number,more:boolean,committed:Head}>
}

async function serve(req: Request, env:Env, enableWake:boolean) {
  if (req.method!=='POST' || req.headers.get('content-type')!=='application/json') throw Error('invalid_request')
  const match = req.headers.get('authorization')?.match(/^Bearer ([^ ]+)$/)
  const def = env.DEFINITION
  const hash = match && sha256(match[1])
  const who = def.principals.find(p=>p.hash===hash)
  if (!who || !validPrincipal(who) || !Number.isSafeInteger(def.expires) || !(Date.now()<def.expires)) throw Error('forbidden')
  const op = new URL(req.url).pathname
  const checkExpiry=()=>{ if (!(Date.now()<def.expires)) throw Error('forbidden') }
  const reader=req.body?.getReader()
  if (!reader) throw Error('invalid_request')
  const decoder=new TextDecoder('utf-8',{fatal:true})
  let text='',bytes=0
  for (;;) {
    const {done,value}=await reader.read()
    checkExpiry()
    if (done) break
    if ((bytes+=value.length)>512*1024) {
      void reader.cancel()
      throw Error('too_large')
    }
    text+=decoder.decode(value,{stream:true})
  }
  text+=decoder.decode()
  const b = JSON.parse(text)
  if (op==='/v1/query' || op==='/v1/query-session') {
    if (!Array.isArray(b.scopes) || !b.scopes.length) throw Error('forbidden')
    const spaces = b.scopes.map((s:Scope)=>allowed(def,who,s))
    if (op==='/v1/query-session') {
      const session=await querySession(env.INDEX,spaces,b.queries,b.options,def.parallelReads)
      await registry(env).verifyRead(session.answers[0].pins,true)
      checkExpiry()
      return session
    }
    let {asOf,atLeast} = b.options || {}
    const projection = new Projection(env.INDEX,{parallelReads:def.parallelReads})
    if (asOf===undefined) {
      await registry(env).checkReadable(spaces)
      const pins = await registry(env).readPins(spaces,b.query.kind)
      if (pins.some(Boolean)) asOf=await Promise.all(pins.map(async (p,i)=>p ?? (await projection.pin(spaces[i])).commit))
    }
    const maxBytes=b.options?.maxBytes
    if (maxBytes!==undefined && (!Number.isSafeInteger(maxBytes) || maxBytes<=0 || maxBytes>(32<<20))) throw Error('invalid_read_budget')
    const answer = await projection.query(spaces,b.query,{asOf,atLeast,maxBytes})
    for (const [i,pin] of answer.pins.entries()) {
      const owners = new Set(pin.heads.map(h=>h.owner))
      if (owners.size!==spaces[i].owners.length || spaces[i].owners.some((o:string)=>!owners.has(o)))
        throw Error('unavailable: incomplete roster')
    }
    await registry(env).verifyRead(answer.pins,b.options?.asOf!==undefined,b.query.kind)
    checkExpiry()
    return answer
  }
  const space = allowed(def,who,b.scope)
  if (op==='/v1/wake') {
    if (!enableWake) throw Error('invalid_request')
    if (!who.write || def.batch!==true || space.order!=='strict' ||
        space.owners.length!==1 || b.owner!==space.owners[0]) throw Error('forbidden')
    if (Object.keys(b).sort().join(',')!=='owner,scope,through' ||
        !Number.isSafeInteger(b.through) || b.through<=0) throw Error('invalid_request')
  }
  if (op==='/v1/telemetry') {
    if (!who.operate) throw Error('forbidden')
    const report=await sampleTelemetry(env,space,b.owner,req.cf?.colo,b.egress===true,who)
    checkExpiry()
    return report
  }
  if (op==='/v1/restore') {
    if (!who.write || !who.operate || (b.input?.stopAfter && env.FAULT_TEST!=='local')) throw Error('forbidden')
    return restore(env,space,b.input)
  }
  if (op==='/v1/read-pins') {
    if (!who.operate) throw Error('forbidden')
    return registry(env).readOverrides(space)
  }
  if (op==='/v1/read-pin') {
    if (!who.operate) throw Error('forbidden')
    if (b.commit!==null) await new Projection(env.INDEX).pin(space,b.commit)
    checkExpiry()
    return registry(env).setReadPin(space,b.kind,b.commit,b.expected)
  }
  if (op==='/v1/sync' || op==='/v1/advance') {
    if (!who.operate) throw Error('forbidden')
    const {compact,reverse,failBeforeHead,repair} = b.options || {}
    let meter:ProjectionMeter|undefined
    const pin=await sync(env,space,{compact,reverse,failBeforeHead:!!env.FAULT_TEST && failBeforeHead},
      repair!==false,undefined,m=>{meter=m},op==='/v1/advance',b.options?.managed===true)
    return b.meter===true ? {pin,meter} : pin
  }
  if (op==='/v1/inventory' && who.operate) return registry(env).inventory(space)
  if (op==='/v1/receipt-page' && (!who.operate || !who.write)) throw Error('forbidden')
  const {route,stub} = await resolveOwner(env,space,b.owner)
  async function confirm(candidate:Head,base:Head|null) {
    const controller=registry(env)
    const colo='ingress:'+(req.cf?.colo||'unknown')
    for (let attempt=0;attempt<8;attempt++) {
      const changed=await controller.observe(route,Date.now(),colo,undefined,candidate,base)
      if (!changed) return
      await stub.confirm(route,changed,candidate)
      if (BigInt(changed.seq)>=BigInt(candidate.seq)) {
        await controller.observe(route,Date.now(),colo)
        return
      }
      base=changed
    }
    throw Error('unavailable: retry receipt')
  }
  if ((op==='/v1/get'||op==='/v1/links') && writer(space,b.type,b.id)!==route.owner) throw Error('wrong_owner')
  switch (op) {
    case '/v1/wake': {
      const base=await assertWritable(env,route)
      const target=stub as DurableObjectStub<Owner & OwnerWake>
      const result=await target.wake(route,b.through,{actor:who.actor,session:who.session})
      if (!result?.committed || !Number.isSafeInteger(result.accepted) ||
          result.accepted<0 || typeof result.more!=='boolean') throw Error('invalid_result')
      const {accepted,more,committed}=result
      validateHead(committed)
      if (routeKey(committed)!==routeKey(route)) throw Error('fenced')
      if (base && (BigInt(committed.seq)<BigInt(base.seq) ||
          (committed.seq===base.seq && committed.digest!==base.digest))) throw Error('owner_rollback')
      // A prior wake may have committed before losing its reply. Even an
      // empty retry must bring the registry up to the verified owner head.
      if (committed.seq!==(base?.seq??'0')) await confirm(committed,base)
      return {accepted,more}
    }
    case '/v1/test-restart': {
      if (!who.operate || !who.write || !['preview','local'].includes(env.FAULT_TEST??'')) throw Error('forbidden')
      // A reply from the aborted call is not evidence of a restart. Require
      // a different instance serving the identical externally fenced head.
      const before=await stub.sample(route)
      try { await stub.restartFixture(route,before.sql.instance) } catch { /* verify on a new stub */ }
      const after=await (await resolveOwner(env,space,b.owner)).stub.sample(route)
      if (after.sql.instance===before.sql.instance || before.committed.digest!==after.committed.digest ||
        before.receipts!==after.receipts) throw Error('restart_unverified')
      return {previous:before.sql.instance,current:after.sql.instance,committed:after.committed,receipts:after.receipts}
    }
    case '/v1/batch': {
      if (!who.write || !def.batch) throw Error('forbidden')
      if (!Array.isArray(b.commands) || !b.commands.length || b.commands.length>64) throw Error('invalid_batch')
      if (b.generation!==route.gen) throw Error('stale_generation')
      const commands=b.commands.map((input:import('./client.ts').Input)=>{
        if (writer(space,input.type,input.id)!==route.owner) throw Error('wrong_owner')
        if (input.expectedHead && input.expectedHead.gen!==route.gen) throw Error('stale_generation')
        return {...input,actor:who.actor,session:who.session}
      })
      const base=await assertWritable(env,route)
      const receipts=await stub.mutateBatch(route,commands,b.generation)
      const highest=receipts.reduce((a,b)=>BigInt(b.seq)>BigInt(a.seq)?b:a)
      await confirm(highest,base)
      return receipts
    }
    case '/v1/mutate': {
      if (!who.write) throw Error('forbidden')
      const cmd = {...b.command,actor:who.actor,session:who.session}
      if (writer(space,cmd.type,cmd.id)!==route.owner) throw Error('wrong_owner')
      if ((b.generation ?? cmd.expectedHead?.gen ?? 1)!==route.gen) throw Error('stale_generation')
      const base=await assertWritable(env,route)
      const receipt = await stub.mutate(route,cmd)
      // This sample is the ingress colo. Do not infer physical DO placement from it.
      await confirm(receipt,base)
      return receipt
    }
    case '/v1/get': return stub.get(route,b.type,b.id)
    case '/v1/get-many': {
      if (def.batch!==true) throw Error('forbidden')
      if (!Array.isArray(b.keys) || !b.keys.length || b.keys.length>64) throw Error('invalid_batch')
      for (const key of b.keys) {
        if (typeof key?.type!=='string' || typeof key.id!=='string') throw Error('invalid_batch')
        if (writer(space,key.type,key.id)!==route.owner) throw Error('wrong_owner')
      }
      return stub.getMany(route,b.keys)
    }
    case '/v1/links': return stub.links(route,b.type,b.id)
    case '/v1/receipt-page': return stub.receiptPage(route,b.pin,b.after,b.limit)
    case '/v1/history': return stub.history(route,b.after,b.limit)
    case '/v1/status': return stub.inspect(route)
    default: throw Error('invalid_request')
  }
}
async function reconcile(env:Env, repair:boolean) {
  if (!(Date.now()<env.DEFINITION.expires)) return
  for (const space of env.DEFINITION.spaces) {
    try { await sync(env,space,{},repair,undefined,undefined,true,true) }
    catch (error) {
      // A partial roll is expected. A later notification or the scheduled audit will revisit it.
      if (!(error instanceof Error && error.message==='unavailable: missing sink intervals')) throw error
    }
  }
}
const gateway = {
  async queue(batch:MessageBatch<{object?:{key?:string}}>,env:Env) {
    if (batch.messages.some(m=>!m.body?.object?.key?.startsWith('inbox/'))) throw Error('unexpected_notification')
    await reconcile(env,false)
  },
  async scheduled(_controller:ScheduledController,env:Env) {
    await reconcile(env,true)
  },
  fetch: handler(false)
}

function handler(enableWake:boolean) {
  return async (req: Request, env:Env) => {
    try {
      const result=await serve(req,env,enableWake)
      if (!(Date.now()<env.DEFINITION.expires)) throw Error('forbidden')
      return Response.json(result,{headers:{'cache-control':'no-store'}})
    } catch (e) {
      const message = e instanceof Error ? e.message : ''
      const diagnostic = env.FAULT_TEST==='preview' && !!req.headers.get('authorization') &&
        env.DEFINITION.principals.some(p=>p.hash===sha256((req.headers.get('authorization')??'').slice(7)) && p.operate)
      const error = env.FAULT_TEST && message==='injected failure before publication' ? 'injected_publication_failure' :
        env.FAULT_TEST==='local' ? message : /^(?:[a-z_]{2,64}|unavailable: [a-z ,]+)$/.test(message) ? message :
          diagnostic ? 'preview: '+message.replace(/[A-Za-z0-9_-]{24,}/g,'[redacted]').slice(0,180) : 'invalid_request'
      return new Response(error,{status:error==='forbidden'?403:error.startsWith('unavailable')?503:409})
    }
  }
}

export function withOwnerWake() {
  return {...gateway,fetch:handler(true)}
}
export default gateway
