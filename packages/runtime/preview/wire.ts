import type {WireCall} from './cadence.ts'
import {createHash} from 'node:crypto'
const digest=(s:string)=>createHash('sha256').update(s).digest('hex')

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
