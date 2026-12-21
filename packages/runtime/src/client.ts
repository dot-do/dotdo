import type { Command, Head, Receipt, Scope, Version, Delta } from 'digital-objects/durable-contract'

import type {Answer, Pin, Query, ReadOptions, PublishOptions, ProjectionMeter} from './projection/model.ts'

export type Input = Omit<Command, 'actor'|'session'>
export interface RestoreRequest {
  owner: string
  commit: string
  expected: Head
  stopAfter?: 'lost_fence'|'fenced'|'staged'|'published'
}
export interface OwnerStatus {
  receipts: number
  pending: number
  committed: Head
  delivered: Head
  audited: Head
  published: Head
}

export function connect(url: string, token: string, send: typeof fetch = fetch) {
  async function call<T>(op: string, body: object): Promise<T> {
    const response = await send(new URL('/v1/' + op, url), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000), headers: {authorization: 'Bearer ' + token, 'content-type':'application/json'},
      body: JSON.stringify(body,(_key,value:unknown)=>{
        if (typeof value==='number' && !Number.isFinite(value)) throw Error('invalid_number')
        return value
      })
    })
    if (!response.ok) {
      if (response.headers.get('content-type')?.startsWith('text/html')) {
        await response.body?.cancel()
        throw Error('upstream HTTP '+response.status)
      }
      throw Error((await response.text()).slice(0,256))
    }
    return response.json() as Promise<T>
  }
  return {
    restore: (scope:Scope,input:RestoreRequest) => call<Pin>('restore',{scope,input}),
    // Explicitly return an authenticated (possibly lagging) vector. Use
    // sync for a complete drain or atLeast for an application freshness fence.
    advance: (scope:Scope,options:PublishOptions & {repair?:boolean,managed?:boolean} = {}) =>
      call<{pin:Pin,meter:ProjectionMeter}>('advance',{scope,options:{repair:false,...options},meter:true}),
    measureSync: (scope:Scope,options:PublishOptions & {repair?:boolean} = {}) =>
      call<{pin:Pin,meter:ProjectionMeter}>('sync',{scope,options,meter:true}),
    sync: (scope: Scope, options: PublishOptions & {repair?:boolean} = {}) => call<Pin>('sync',{scope,options}),
    querySession: (scopes:Scope[],queries:Query[],options:import('./projection/session.ts').SessionOptions) =>
      call<import('./projection/session.ts').SessionResult>('query-session',{scopes,queries,options}),
    query: (scopes: Scope[], query: Query, options: ReadOptions = {}) => call<Answer>('query',{scopes,query,options}),
    readPins: (scope:Scope) => call<Record<Query['kind'],string|null>>('read-pins',{scope}),
    setReadPin: (scope: Scope, kind: Query['kind'], commit: string|null, expected: string|null) =>
      call<{kind:string,commit:string|null}>('read-pin',{scope,kind,commit,expected}),
    telemetry: (scope:Scope,owner:string,egress=false) =>
      call<import('./telemetry-model.ts').Snapshot>('telemetry',{scope,owner,egress}),
    inventory: (scope: Scope) => call<unknown[]>('inventory',{scope}),
    owner(scope: Scope, owner: string) {
      const run = <T>(op: string, args = {}) => call<T>(op, {scope, owner, ...args})
      return {
        mutateBatch: (commands:Input[],generation:number) => run<Receipt[]>('batch',{commands,generation}),
        mutate: (command: Input,generation?:number) => run<Receipt>('mutate',{command,generation}),
        get: (type: string, id: string) => run<Version|null>('get',{type,id}),
        getMany: (keys: readonly {type:string,id:string}[]) =>
          run<{committed:Head,rows:(Version|null)[]}>('get-many',{keys}),
        links: (type: string, id: string) => run<Delta[]>('links',{type,id}),
        history: (after = '0', limit = 100) => run<Version[]>('history',{after,limit}),
        status: () => run<OwnerStatus>('status')
      }
    }
  }
}
