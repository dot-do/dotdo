import {build} from 'esbuild'
import {Miniflare} from 'miniflare'
import {resolve} from 'node:path'
import {sha256} from 'digital-objects/durable-contract'
import {connect, type Send} from '../../src/account/restore.ts'
import type {At, Line} from '../../src/account/contract.ts'

export const at:At={tenant:'studio',env:'test',ns:'careers.example',account:'acct_1'}
let bundled:Promise<string>|undefined
const script=()=>bundled??=build({entryPoints:[resolve(import.meta.dirname,'worker.ts')],bundle:true,write:false,
  external:['cloudflare:*','node:*'],format:'esm',platform:'neutral',conditions:['browser'],mainFields:['module','main']})
  .then(b=>b.outputFiles[0].text)

// A neighbour's Worker. Whatever it is asked, its binding's props decide.
const caller=`export default {async fetch(req,env) {
  const {binding,call,at,body}=await req.json()
  try { return Response.json(await env[binding][call](at,body)) }
  catch (error) { return new Response(String(error),{status:500}) }
}}`

export async function start({dir,later=0,faults=true}:{dir?:string,later?:number,faults?:boolean}={}) {
  const keys:Record<string,string>={}
  const key=(name:string,tenants:string[],role:string)=>{
    const token=crypto.randomUUID()
    keys[name]=token
    return [sha256(token),{caller:name,tenants,role}]
  }
  const ACCOUNT_KEYS=JSON.stringify(Object.fromEntries([
    key('ops',['studio','other'],'operate'),key('use',['studio'],'use'),key('manage',['studio'],'manage'),key('other',['other'],'operate')]))
  const to=(props?:Record<string,unknown>)=>({name:'accounts',entrypoint:'Accounts',...(props && {props})})
  const common={modules:true as const,compatibilityDate:'2026-07-14',compatibilityFlags:['nodejs_compat']}
  const mf=new Miniflare({host:'127.0.0.1',port:0,cf:false,...(dir && {durableObjectsPersist:dir}),workers:[
    {...common,name:'accounts',script:await script(),bindings:{ACCOUNT_ENV:'test',ACCOUNT_KEYS,LATER:later,...(faults && {FAULT_TEST:'on'})},
      durableObjects:{ACCOUNTS:{className:'Account',useSQLite:true}}},
    {...common,name:'caller',script:caller,serviceBindings:{
      FULL:to({env:'test',caller:'platform',role:'operate'}),
      STUDIO:to({env:'test',caller:'platform',role:'use',tenants:['studio']}),
      LIVE:to({env:'live',caller:'platform',role:'operate'}),
      NONE:to(),ODD:to({env:'test',caller:'platform',role:'operate',extra:1}),
    }},
  ]})
  const url=String(await mf.ready)
  const as=(name:string):Send=>connect(url,keys[name],3)
  const post=(path:string,body:string,headers:Record<string,string>={})=>fetch(new URL(path,url),{method:'POST',body,
    headers:{authorization:'Bearer '+keys.ops,'content-type':'application/json',...headers}})
  return {
    send:as('ops'),as,post,keys,url,close:()=>mf.dispose(),
    clock:(now:number|string)=>post('/clock',String(new Date(now).getTime())),
    object:async(at:At,method:string,...args:unknown[])=>(await post('/object',JSON.stringify({at,epoch:1,method,args}))).json() as Promise<any>,
    objectIn:async(epoch:number,at:At,method:string,...args:unknown[])=>(await post('/object',JSON.stringify({at,epoch,method,args}))).json() as Promise<any>,
    async bound(binding:string,call:string,at:unknown,body:unknown={}) {
      const caller=await mf.getWorker('caller') as unknown as {fetch(url:string,init:object):Promise<Response>}
      const res=await caller.fetch('http://caller/',{method:'POST',body:JSON.stringify({binding,call,at,body})})
      if (!res.ok) throw Error(await res.text())
      return await res.json() as any
    },
  }
}

const hash=sha256('question')
export const answerHash=sha256('answer')
/** Short forms of the calls a caller makes for one account. */
export function account(send:Send, where:At=at) {
  let n=0
  const next=()=>'admin_'+ ++n+'_'+crypto.randomUUID()
  return {
    grant:(grant='key_1',expiresAt:number|null=null,operations=['lookup'])=>send('putGrant',where,{id:next(),grant,operations,expiresAt}),
    revoke:(grant='key_1')=>send('revokeGrant',where,{id:next(),grant}),
    meter:(meter:string,limit:string,rest:object={})=>send('setMeter',where,{id:next(),meter,period:'none',limit,...rest}),
    reserve:(id:string,attempt:string,amount:string|Line[][]='1',rest:object={})=>send('reserve',where,{id,attempt,grant:'key_1',
      operation:'lookup',anyOf:typeof amount==='string' ? [[{meter:'spend',amount}]] : amount,ttlMs:60_000,requestHash:hash,...rest}),
    commit:(id:string,attempt:string,amount:string|Line[]='1',rest:object={})=>send('commit',where,{id,attempt,
      lines:typeof amount==='string' ? [{meter:'spend',amount}] : amount,resultHash:answerHash,...rest}),
    release:(id:string,attempt:string,reason='failed')=>send('release',where,{id,attempt,reason}),
    read:()=>send('read',where,{}),
    async journal() {
      const rows:any[]=[]
      for (let after='0:0';;) {
        const page=await send('history',where,{after,limit:1000})
        if (!page.ok) throw Error(page.reason)
        if (!page.rows.length) return rows
        rows.push(...page.rows)
        after=page.next
      }
    },
  }
}
export const no=(reason:string)=>({ok:false,reason})
export const used=(state:any,meter='spend')=>{
  const m=state.meters.find((m:any)=>m.meter===meter)
  return [m.used,m.held]
}
