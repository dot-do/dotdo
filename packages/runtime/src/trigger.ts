export interface PublicationPoll {
  reason:'receipt'|'watchdog'
  signal:AbortSignal
}

export interface TriggerOptions {
  intervalMs:number
  coalesceMs?:number
  signal?:AbortSignal
  poll:(event:PublicationPoll)=>Promise<unknown>
}

// A notification is a hint to recheck the entire authorized frontier. It
// carries no position or authority and never enters an in-memory receipt queue.
export class PublicationTrigger {
  readonly done:Promise<void>
  readonly #poll:TriggerOptions['poll']
  readonly #interval:number
  readonly #delay:number
  readonly #signal?:AbortSignal
  readonly #controller=new AbortController()
  readonly #stats={observations:0,coalesced:0,receiptPolls:0,watchdogPolls:0,missedTicks:0}
  #resolve!:()=>void
  #reject!:(reason:unknown)=>void
  #timer?:ReturnType<typeof setTimeout>
  #state:'open'|'closing'|'aborting'|'done'='open'
  #active=false
  #receiptAt=Infinity
  #watchdogAt:number

  constructor({intervalMs,coalesceMs=0,poll,signal}:TriggerOptions) {
    if (!Number.isSafeInteger(intervalMs) || intervalMs<1 || intervalMs>0x7fffffff ||
        !Number.isSafeInteger(coalesceMs) || coalesceMs<0 || coalesceMs>0x7fffffff ||
        typeof poll!=='function') throw Error('invalid_publication_trigger')
    this.#interval=intervalMs
    this.#delay=coalesceMs
    this.#poll=poll
    this.#signal=signal
    this.#watchdogAt=performance.now()+intervalMs
    this.done=new Promise<void>((resolve,reject)=>{ this.#resolve=resolve; this.#reject=reject })
    // A caller may join via close() after an asynchronous failure. Keep the
    // original rejected promise available to both that caller and live monitors.
    void this.done.catch(()=>{})
    if (signal?.aborted) this.abort(signal.reason)
    else {
      signal?.addEventListener('abort',this.#cancel,{once:true})
      this.#schedule()
    }
  }

  get stats() { return {...this.#stats} }

  /** Call after acknowledgement. True means accepted for scheduling only. */
  observe() {
    if (this.#state!=='open') return false
    this.#stats.observations++
    if (this.#receiptAt!==Infinity) this.#stats.coalesced++
    else {
      this.#receiptAt=performance.now()+this.#delay
      this.#schedule()
    }
    return true
  }

  /** Stop watchdogs, join the current call and drain one outstanding hint. */
  close() {
    if (this.#state==='open') {
      this.#state='closing'
      this.#schedule()
    }
    return this.done
  }

  /** Drop pending hints. A running poll must settle before done rejects. */
  abort(reason?:unknown) {
    if (this.#state==='done' || this.#state==='aborting') return
    this.#state='aborting'
    this.#receiptAt=Infinity
    this.#controller.abort(reason)
    this.#schedule()
  }

  #cancel=()=>this.abort(this.#signal?.reason)

  #schedule() {
    if (this.#active || this.#state==='done') return
    clearTimeout(this.#timer)
    this.#timer=undefined
    if (this.#state==='open') {
      const wait=Math.min(this.#watchdogAt,this.#receiptAt)-performance.now()
      this.#timer=setTimeout(this.#wake,Math.max(0,Math.ceil(wait)))
    } else if (this.#state==='closing' && this.#receiptAt!==Infinity) {
      void this.#run('receipt')
    } else {
      this.#state='done'
      this.#signal?.removeEventListener('abort',this.#cancel)
      const {signal}=this.#controller
      if (signal.aborted) this.#reject(signal.reason)
      else this.#resolve()
    }
  }

  #wake=()=>{
    if (this.#state!=='open' || this.#active) return
    const now=performance.now()
    if (now>=this.#watchdogAt) void this.#run('watchdog')
    else if (now>=this.#receiptAt) void this.#run('receipt')
    else this.#schedule()
  }

  async #run(reason:PublicationPoll['reason']) {
    this.#active=true
    this.#receiptAt=Infinity
    const start=performance.now()
    this.#watchdogAt=start+this.#interval
    if (reason==='receipt') this.#stats.receiptPolls++
    else this.#stats.watchdogPolls++
    try {
      await this.#poll({reason,signal:this.#controller.signal})
    } catch (error) {
      this.abort(error)
    } finally {
      this.#stats.missedTicks+=Math.floor((performance.now()-start)/this.#interval)
      this.#active=false
      this.#schedule()
    }
  }
}
