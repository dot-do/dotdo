// The real Worker with a movable clock and optional later schema steps.
import app, {Account as Base, Accounts, type Env} from '../../src/account/worker.ts'
import {objectName, type At} from '../../src/account/contract.ts'
import {run, type Ordering} from './orderings.ts'
export {Accounts}

const real=Date.now
let offset=0
Date.now=()=>real()+offset

const later=[
  {sql:'ALTER TABLE account_grants ADD COLUMN note TEXT',oldest:1},
  {sql:'ALTER TABLE account_meters ADD COLUMN unit TEXT',oldest:4},
]
type TestEnv=Env & {LATER?:number}
export class Account extends Base<TestEnv> {
  protected override get steps() { return [...super.steps,...later.slice(0,this.env.LATER ?? 0)] }
  sql(query:string, ...args:SqlStorageValue[]) { return this.ctx.storage.sql.exec(query,...args).toArray() }
  prune() { return this.alarm() }
  quit() { this.ctx.abort('quit') }
  async lose() {
    await this.ctx.storage.deleteAll()
    await this.ctx.storage.sync()
    this.ctx.abort('lost')
  }
}
export default {
  async fetch(req:Request, env:TestEnv) {
    const url=new URL(req.url)
    if (url.pathname==='/clock') {
      offset=Number(await req.text())-real()
      return new Response('ok')
    }
    // Reach one object directly, as no caller can.
    if (url.pathname==='/object') {
      const {at,epoch,method,args}=await req.json() as {at:At,epoch:number,method:string,args:unknown[]}
      try { return Response.json(await (env.ACCOUNTS.getByName(objectName(at,epoch)) as any)[method](...args) ?? null) }
      catch (error) { return Response.json(String(error)) }
    }
    if (url.pathname==='/orderings') {
      const {from,orders}=await req.json() as {from:number,orders:Ordering[]}
      const send=async(call:string,at:At,body:object)=>(await app.fetch(new Request('http://x/v1/'+call,{method:'POST',
        headers:{authorization:req.headers.get('authorization')!,'content-type':'application/json'},body:JSON.stringify({at,body})}),env)).json()
      const out:unknown[]=[]
      let next=0
      await Promise.all(Array.from({length:8},async()=>{
        for (let i;(i=next++)<orders.length;) {
          try { out[i]=await run(env.ACCOUNTS as any,send,'o'+(from+i),orders[i]) }
          catch (error) { out[i]={problems:['failed: '+(error instanceof Error ? error.stack : error)],how:'failed',calls:[]} }
        }
      }))
      return Response.json(out)
    }
    return app.fetch(req,env)
  },
}
