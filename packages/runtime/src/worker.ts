import {DurableOwner} from 'digital-objects/durable-worker'
import {canonical, sha256, type Route, type Version} from 'digital-objects/durable-contract'
import {allowed, writer, type Definition} from './definition.ts'
import {Registry,registry,resolveOwner} from './registry.ts'
export {Registry}
export interface Env {
  REGISTRY: DurableObjectNamespace<Registry>
  OWNERS: DurableObjectNamespace<Owner>
  INDEX: R2Bucket
  DEFINITION: Definition
  FAULT_TEST?: string
  ARCHIVE?: Fetcher
  STREAM?: {send(batch:{payload:string}[]):Promise<void>}
}

export class Owner extends DurableOwner<Env> {
  protected override async authorize(route: Route) {
    if (Date.now() >= this.env.DEFINITION.expires) throw Error('expired')
    await registry(this.env).verify(route)
  }
  protected override beforeCommit(row: Version) {
    if (this.env.FAULT_TEST === 'local' && row.event==='test-abort') throw Error('injected_rollback')
  }
  protected override async deliver(_route:Route, rows:Version[]) {
    if (this.env.ARCHIVE) {
      const r = await this.env.ARCHIVE.fetch('https://archive.local/batches',{method:'POST',body:rows.map(canonical).join('\n')+'\n'})
      if (!r.ok) throw Error('delivery_failed')
    } else if (this.env.STREAM) await this.env.STREAM.send(rows.map(row=>({payload:canonical(row)})))
    else throw Error('sink_unavailable')
  }
}
async function serve(req: Request, env:Env) {
  if (req.method!=='POST' || req.headers.get('content-type')!=='application/json') throw Error('invalid_request')
  const match = req.headers.get('authorization')?.match(/^Bearer ([^ ]+)$/)
  const def = env.DEFINITION
  const hash = match && sha256(match[1])
  const who = def.principals.find(p=>p.hash===hash)
  if (!who || !(Date.now()<def.expires)) throw Error('forbidden')
  const op = new URL(req.url).pathname
  const text = await req.text()
  if (text.length>512*1024) throw Error('too_large')
  const b = JSON.parse(text)
  const space = allowed(def,who,b.scope)
  if (op==='/v1/inventory' && who.operate) return registry(env).inventory(space)
  const {route,stub} = await resolveOwner(env,space,b.owner)
  switch (op) {
    case '/v1/mutate': {
      if (!who.write) throw Error('forbidden')
      const cmd = {...b.command,actor:who.actor,session:who.session}
      if (writer(space,cmd.type,cmd.id)!==route.owner) throw Error('wrong_owner')
      const receipt = await stub.mutate(route,cmd)
      // This sample is the ingress colo. Do not infer physical DO placement from it.
      await registry(env).observe(route,Date.now(),'ingress:' + (req.cf?.colo || 'unknown'))
      return receipt
    }
    case '/v1/get': return stub.get(route,b.type,b.id)
    case '/v1/links': return stub.links(route,b.type,b.id)
    case '/v1/history': return stub.history(route,b.after,b.limit)
    case '/v1/status': return stub.inspect(route)
    default: throw Error('invalid_request')
  }
}
export default {
  async fetch(req: Request, env:Env) {
    try {
      return Response.json(await serve(req,env),{headers:{'cache-control':'no-store'}})
    } catch (e) {
      const message = e instanceof Error ? e.message : ''
      const error = /^(?:[a-z_]{2,64}|unavailable: [a-z ,]+)$/.test(message) ? message : 'invalid_request'
      return new Response(error,{status:error==='forbidden'?403:error.startsWith('unavailable')?503:409})
    }
  }
}
