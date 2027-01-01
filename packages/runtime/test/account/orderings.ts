// Runs inside the test Worker, next to the real objects, so that thousands of orderings take seconds.
import {canonical, sealVersion, sha256, ZERO, type Version} from 'digital-objects/durable-contract'
import {objectName, type At} from '../../src/account/contract.ts'
import {move} from '../../src/account/move.ts'
import {restore, type Send} from '../../src/account/restore.ts'

export const steps=['charge','import','partial','foreign','damaged','discard','step','move','restore','backup','lose1','lose2'] as const
export type Step=typeof steps[number]
/** `pause`: a move is already under way and has made this many of its calls. `end`: what becomes of a move still under way. */
export type Ordering={pause:number|null, steps:Step[], end:'finish'|'killed'}
export type Outcome={problems:string[], how:string, calls:string[]}
type Ns={getByName(name:string):any}

const at0={tenant:'studio',env:'test',ns:'careers.example'}
const line=[{meter:'spend',amount:'1'}], hash=sha256('x')
const writes=['receive','pause','claim','seal','activate']

/** The real move, held before each call it makes. */
class Held {
  calls:string[]=[]
  result:Promise<any>
  #go:((run:boolean)=>void)[]=[]
  #waiting!:()=>void
  #arrived=new Promise<void>(done=>{ this.#waiting=done })
  over=false
  /** How often epoch 2 had lost its storage when the move last reached it. */
  saw=0
  constructor(at:At, object:(epoch:number)=>any, losses:()=>number) {
    const held=(epoch:number)=>new Proxy({},{get:(_,name:string)=>async(...args:unknown[])=>{
      this.calls.push(name+epoch)
      const run=await new Promise<boolean>(go=>{ this.#go.push(go); this.#waiting() })
      if (!run) throw Error('killed')
      if (epoch===2) this.saw=losses()
      return object(epoch)[name](...args)
    }}) as any
    this.result=(async()=>move(at,1,held(1),held(2)))().catch(e=>({ok:false,reason:String(e)}))
      .finally(()=>{ this.over=true; this.#waiting() })
  }
  async one() {
    await this.#arrived
    if (this.over) return
    const [go]=this.#go.splice(0,1)
    if (!this.#go.length) this.#arrived=new Promise(done=>{ this.#waiting=done })
    go(true)
    await this.#arrived
  }
  /** Up to the next call that changes something. */
  async step() {
    do await this.one()
    while (!this.over && !writes.includes(this.calls.at(-1)!.slice(0,-1)))
  }
  async finish() { while (!this.over) await this.one(); return this.result }
  async kill() { await this.#arrived; for (const go of this.#go) go(false); await this.result }
}

export async function run(ns:Ns, send:Send, account:string, order:Ordering):Promise<Outcome> {
  const at:At={...at0,account}, problems:string[]=[], object=(epoch:number)=>ns.getByName(objectName(at,epoch))
  // Each acknowledged charge, and whether the first epoch's storage was lost after it.
  const paid=new Map<string,{lost1:boolean}>()
  let n=0, lostAny=false, lost2=0, held:Held|undefined
  const charge=async()=>{
    const id='c'+n++, held=await send('reserve',at,{id,attempt:'a',grant:'k',operation:'o',anyOf:[line],ttlMs:3_600_000,requestHash:hash})
    if (!held.ok) return held.reason as string
    const done=await send('commit',at,{id,attempt:'a',lines:line,resultHash:hash})
    if (done.ok) paid.set(id,{lost1:false})
    return done.ok ? 'ok' : done.reason as string
  }
  const setUp=async()=>{
    await send('putGrant',at,{id:'g',grant:'k',operations:['o'],expiresAt:null})
    await send('setMeter',at,{id:'m',meter:'spend',period:'none',limit:'1000000'})
  }
  /** Committed ids in everything an object stores, serving or not. */
  const stored=async(epoch:number)=>{
    const rows=[...await object(epoch).sql('SELECT version FROM account_archive'),...await object(epoch).sql('SELECT version FROM owner_versions')]
    return new Set(rows.map((r:any)=>JSON.parse(r.version)).filter((r:Version)=>r.event==='commit').map((r:Version)=>JSON.parse(r.data).id as string))
  }
  /** ok:true may leave out a charge only if the reply and the journal say so, or if nothing that is left knew of it. */
  const judge=async(what:string, call:()=>Promise<any>, saw=()=>lost2)=>{
    const before=new Set([...await stored(1),...await stored(2)])
    let reply:any
    try { reply=await call() } catch (error) { return {ok:false,reason:String(error)} }
    // What is lost after the last look is lost after the answer, and the next call finds it.
    if (!reply.ok || saw()!==lost2) return reply
    const now=await stored(2), missing=[...paid].filter(([id,{lost1}])=>!now.has(id) && !(lost1 && !before.has(id))).map(([id])=>id)
    if (missing.length && !reply.lost) problems.push(`${what} said ok without ${missing}`)
    const first=(await object(2).sql('SELECT version FROM owner_versions ORDER BY pos LIMIT 1'))[0]
    const start=first && JSON.parse(JSON.parse(first.version).data)
    if (!start?.from) problems.push(`${what} said ok, and epoch 2 has not started`)
    else if (canonical(start.lost ?? null)!==canonical(reply.lost ?? null)) problems.push(`${what}: the journal and the reply differ about the loss`)
    return reply
  }

  await setUp()
  await charge()
  const saved=await send('export',at,{epoch:1,after:'0:0',limit:1000}), good:Version[]=saved.rows
  const chain=(rows:Version[])=>{
    let prev:string=ZERO
    return rows.map((row,i)=>{
      const {digest:_d,h:_h,schema:_s,...fields}=row
      const made=sealVersion({...fields,session:'other',prev,seq:String(i+1)})
      prev=made.digest
      return made
    })
  }
  const other=(id:string)=>({...good[2],id,act:JSON.stringify([id,'a']),data:canonical({...JSON.parse(good[2].data),id})})
  const foreign=chain([...good,other('z1'),other('z2')])
  const outside=(rows:Version[]):Send=>async(call,_at,body:any)=>{
    if (call!=='export') throw Error('not a source')
    const done=body.after==='0:0' ? 0 : Number(body.after.split(':')[1]), page=rows.slice(done,done+2)
    return {ok:true,rows:page,results:[],next:'1:'+(done+page.length),head:'1:'+rows.length,digest:rows.at(-1)!.digest}
  }
  const broken=outside(good.map((row,i)=>i===2 ? {...row,data:'{}'} : row))

  const lose=async(epoch:1|2)=>{
    lostAny=true
    if (epoch===2) lost2++
    if (epoch===1) for (const c of paid.values()) c.lost1=true
    await object(epoch).lose().catch(()=>{})
  }
  const act:Record<Step,()=>Promise<unknown>>={
    charge,
    import:async()=>{
      const page=await object(1).page(at,1,'0:0',1000,true)
      if (page.ok) await send('import',at,{epoch:2,rows:page.rows,results:[]})
    },
    partial:()=>send('import',at,{epoch:2,rows:good.slice(0,2),results:[]}),
    foreign:()=>send('import',at,{epoch:2,rows:foreign,results:[]}),
    damaged:async()=>{
      const reply=await judge('restore from a damaged copy',()=>restore(send,at,1,broken))
      if (reply.ok) problems.push('a damaged copy was restored')
    },
    discard:()=>send('discard',at,{epoch:2}),
    step:async()=>{
      if (!held || held.over) held=new Held(at,object,()=>lost2)
      await held.step()
      if (held.over) await judge('move in steps',()=>held!.result,()=>held!.saw)
    },
    move:()=>judge('move',()=>send('move',at,{epoch:1})),
    restore:()=>judge('restore',()=>restore(send,at,1)),
    backup:()=>judge('restore from a copy',()=>restore(send,at,1,outside(good))),
    lose1:()=>lose(1),
    lose2:()=>lose(2),
  }

  if (order.pause!==null) {
    held=new Held(at,object,()=>lost2)
    for (let i=0;i<order.pause && !held.over;i++) await held.one()
  }
  for (const step of order.steps) await act[step]()
  if (held && !held.over) {
    if (order.end==='killed') await held.kill()
    else await judge('move to its end',()=>held!.finish(),()=>held!.saw)
  }

  const serving=[]
  for (const epoch of [1,2]) if ((await object(epoch).read(at,epoch)).ok) serving.push(epoch)
  if (serving.length>1) problems.push('serving: '+serving)

  // Restart the first object. That also ends the pause of a move that gave up, rather than wait for it.
  await object(1).quit().catch(()=>{})
  // What ACCOUNT.md says to do when an account does not serve.
  const serves=async()=>(await send('read',at,{})).ok
  let how='serves'
  const recover=async(name:string, call:()=>Promise<any>)=>{
    if (await serves()) return
    how=name
    const reply=await judge(name,call)
    if (!lostAny && reply.lost) problems.push(name+' lost entries although no storage was lost')
  }
  await recover('repeat the restore',()=>restore(send,at,1))
  if (!await serves()) {
    const {head,copy}=await send('move',at,{epoch:1})
    if (head?.seq==='0' && copy.seq!=='0' && copy.digest!==foreign.at(-1)!.digest) {
      await recover('name the copy, as the original is empty',()=>send('move',at,{epoch:1,expect:copy}))
    }
    if (!await serves()) await send('discard',at,{epoch:2})
    if (head?.seq!=='0') {
      await recover('discard and restore',()=>restore(send,at,1))
      await recover('name the original, as the next epoch is gone',()=>restore(send,at,1,send))
    }
    await recover('restore from a copy elsewhere',()=>restore(send,at,1,outside(good)))
  }
  if (!await serves()) problems.push('it never serves again')
  else {
    // An account that lost everything starts afresh.
    if (lostAny) await setUp()
    const answer=await charge()
    if (answer!=='ok') problems.push('it serves, and refuses a charge: '+answer)
  }
  return {problems,how,calls:held?.calls ?? []}
}
