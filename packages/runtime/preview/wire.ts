import {setTimeout as sleep} from 'node:timers/promises'
import {transient} from './limits.ts'
import type {WireCall} from './cadence.ts'
import {createHash} from 'node:crypto'
const digest=(s:string)=>createHash('sha256').update(s).digest('hex')


// A lost response can precede or follow a commit. Only the single-command
// synthetic workload has an authenticated, replayable identity here. Do not
// infer a safe retry from TypeError alone or from provider text.
function replayable(path:string,init:RequestInit) {
  if(path!=='/v1/mutate' || init.method!=='POST' || init.redirect!=='error' ||
    !init.signal || typeof init.body!=='string') return false
  try {
    const {scope,owner,command:c}=JSON.parse(init.body)
    return !!scope && typeof owner==='string' && owner.length>0 && c.step===0 &&
      typeof c.act==='string' && /^bench-[0-9]{6}$/.test(c.act) && c.key===c.act
  } catch { return false }
}

type Hooks={
  before:(attempt:number)=>void
  after:(status:number)=>void
  failure:(kind:'timeout'|'socket'|'other')=>void
  transient:()=>void
}

export async function windowResponse(url:Parameters<typeof fetch>[0],init:RequestInit,
    hooks:Hooks,send:typeof fetch=fetch) {
  const path=new URL(String(url)).pathname
  const signal=init.signal??undefined
  for(let i=0;;i++) {
    signal?.throwIfAborted()
    hooks.before(i)
    let response:Response
    try { response=await send(url,init) }
    catch(error) {
      const code=(error as {cause?:{code?:unknown}})?.cause?.code
      const socket=error instanceof TypeError && error.message==='fetch failed' &&
        typeof code==='string' && ['ECONNRESET','EPIPE','UND_ERR_SOCKET','EAI_AGAIN'].includes(code)
      hooks.failure(error instanceof Error && error.name==='TimeoutError'?'timeout':socket?'socket':'other')
      if(i>=2 || !socket || signal?.aborted || !replayable(path,init)) throw error
      hooks.transient()
      await sleep(250*(i+1),undefined,{signal})
      continue
    }
    hooks.after(response.status)
    if(!await transient(response)) return response
    hooks.transient()
    if(i>=2) return response
    await response.body?.cancel()
    await sleep(250*(i+1),undefined,{signal})
  }
}

// Count logical requests at the fetch boundary. A platform retry reuses
// exactly the same body and signal. Never log authorization or error text.
export class PollWitness {
  readonly calls:WireCall[]=[]
  #mono=performance.now()
  #wall=Date.now()
  now=()=>this.#wall+(performance.now()-this.#mono)
  begin(path:string,body:BodyInit|null|undefined) {
    if (path!=='/v1/advance' && path!=='/v1/sync') return
    if (typeof body!=='string') throw Error('poll_body')
    const call:WireCall={ordinal:this.calls.length,op:path==='/v1/sync'?'sync':'advance',
      bodySha256:digest(body),sent:this.now(),sentUTC:Date.now(),
      received:0,receivedUTC:0,attempts:0,kind:'error'}
    this.calls.push(call)
    return call
  }
  async finish(call:WireCall,response:Response) {
    if (response.ok) {
      const {pin,meter}=await response.clone().json() as {pin:unknown,meter:unknown}
      call.pinSha256=digest(JSON.stringify(pin))
      call.meterSha256=digest(JSON.stringify(meter))
      call.kind='ok'
    } else {
      const message=await response.clone().text()
      if (message==='injected_publication_failure') call.kind='interruption'
      if (message==='unavailable: missing sink intervals') call.kind='sink-lag'
    }
    call.received=this.now()
    call.receivedUTC=Date.now()
  }
}

export function cadenceBinding(revision:Record<string,string>) {
  const {cadence,runner,frontiers,bundle,wire,checker}=revision
  return digest(JSON.stringify([cadence,runner,frontiers,bundle,wire,checker]))
}
