import {scopeKey} from 'digital-objects/durable-contract'
import type {Egress,Snapshot} from './telemetry-model.ts'
import type {Principal,Space} from './definition.ts'
import {registry,resolveOwner} from './registry.ts'
import type {Env} from './worker.ts'

const endpoint = 'https://workers.cloudflare.com/cf.json'

function colo(value:unknown) {
  return typeof value==='string' && /^[A-Z]{3}$/.test(value) ? value : null
}

/** Only from inside a DO, by explicit operator request and deployment opt-in.
 * A missing or failed probe tells us nothing about service availability.
 */
export async function probeEgress(configured?:string):Promise<Egress> {
  const source = 'cf.json'
  if (configured!==endpoint) return {source,seen:Date.now(),status:'disabled',colo:null}
  try {
    const result = await fetch(endpoint,{method:'GET',redirect:'manual',signal:AbortSignal.timeout(2000)})
    if (result.status!==200 || !result.body) {
      await result.body?.cancel()
      throw Error('probe_failed')
    }
    const reader = result.body.getReader()
    const decoder = new TextDecoder('utf-8',{fatal:true})
    let text = '', bytes = 0
    while (true) {
      const {value,done} = await reader.read()
      if (done) break
      if ((bytes+=value.byteLength)>16384) {
        await reader.cancel()
        throw Error('probe_too_large')
      }
      text+=decoder.decode(value,{stream:true})
    }
    const name = colo(JSON.parse(text+decoder.decode()).colo)
    if (name) return {source,seen:Date.now(),status:'observed',colo:name}
  } catch {
    // Never retain the response body, error text, headers or request metadata.
  }
  return {source,seen:Date.now(),status:'unavailable',colo:null}
}

export async function sampleTelemetry(env:Env,space:Space,owner:string,ingress:unknown,egress:boolean,
  who:Principal):Promise<Snapshot> {
  if (!who.operate || !who.scopes.some(s=>scopeKey(s)===scopeKey(space))) throw Error('forbidden')
  const arrived = {seen:Date.now(),colo:colo(ingress)}
  const {route,stub} = await resolveOwner(env,space,owner)
  const sample = {...await stub.sample(route,egress),ingress:arrived}
  // Registry counters can include activity outside this tenant. Return them
  // only when the operator has all configured grants, never inside inventory.
  const all = env.DEFINITION.spaces.every(s=>who.scopes.some(grant=>scopeKey(grant)===scopeKey(s)))
  const {id,registrySql} = await registry(env).recordSample(route,sample)
  return {...sample,id,registrySql:all?registrySql:null}
}
