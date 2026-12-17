import { sealVersion, ZERO, type Scope, type Head, type Version, type Delta } from 'digital-objects/durable-contract'

export const scope: Scope = { tenant: 'tenant-a', env: 'dev', ns: 'books.example/shop', branch: 'main', variant: 'control' }
export const dataset = 'https://schema.org.ai/Dataset'
export const repo = 'https://github.com/vercel/next.js'
export const link = (ref: string, deleted: 0 | 1 = 0): Delta => ({ verb:'uses', ref, deleted })

export function source(owner: string, identity = scope, gen = 1): Head {
  return { ...identity, owner, gen, epoch: gen, obj: owner + '-' + gen, seq:'0', digest:ZERO }
}

type Change = Partial<Pick<Version, 'id'|'type'|'rels'|'data'|'deleted'|'event'|'content'>>
export function next(prior: Head, change: Change = {}): Version {
  const {tenant,env,ns,branch,variant,owner,obj,epoch,gen} = prior
  const seq = String(BigInt(prior.seq) + 1n)
  return sealVersion({
    tenant,env,ns,branch,variant,owner,obj,epoch,gen,seq,prev:prior.digest,ts:1740000000000 + Number(seq),
    actor:'artist',session:'winter',act:'create.'+owner+'.'+seq,step:1,source:'test',type:'Print',
    id:owner,event:'create',deleted:0,rels:[],data:'{"price": 1, "stock": true, "sale": null}',content:'',
    ...change,
  })
}
