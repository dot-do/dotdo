import type { Command, Head, Receipt, Scope, Version, Delta } from 'digital-objects/durable-contract'

export type Input = Omit<Command, 'actor'|'session'>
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
      method: 'POST', headers: {authorization: 'Bearer ' + token, 'content-type':'application/json'},
      body: JSON.stringify(body)
    })
    if (!response.ok) throw Error(await response.text())
    return response.json() as Promise<T>
  }
  return {
    owner(scope: Scope, owner: string) {
      const run = <T>(op: string, args = {}) => call<T>(op, {scope, owner, ...args})
      return {
        mutate: (command: Input) => run<Receipt>('mutate',{command}),
        get: (type: string, id: string) => run<Version|null>('get',{type,id}),
        links: (type: string, id: string) => run<Delta[]>('links',{type,id}),
        history: (after = '0', limit = 100) => run<Version[]>('history',{after,limit}),
        status: () => run<OwnerStatus>('status')
      }
    }
  }
}
