import {createHash, randomUUID} from 'node:crypto'
import {DurableOwner, type OwnerOperation} from 'digital-objects/durable-worker'
import {canonical, readVersion, sha256, ZERO, type Head, type Route, type Version} from 'digital-objects/durable-contract'
import {
  bytes, changes, cursorOf, inputOf, objectName, parseCursor, Refusal, refuse,
  type Answer, type At, type Bodies, type Change, type Refused, type Result,
} from './contract.ts'
import {Ledger, steps, type Step} from './ledger.ts'

export type Fault = 'before-commit'|'after-commit'
export interface ObjectEnv { ACCOUNTS: {idFromName(name:string):DurableObjectId} }
type Cut = {epoch:number, seq:string, digest:string}
type Live = {now?:number, answer?:Answer, result?:string, fault?:Fault}

const keep = 48*3_600_000
const resultPage = 1<<20

/** The transaction found the call already settled, by a racer or an earlier try. */
class Settled extends Error {
  readonly answer:Answer
  constructor(answer:Answer) { super('settled'); this.answer=answer }
}

/**
 * One account in one epoch. The journal records what callers asked for.
 * `beforeCommit` decides, in the same transaction, and throws to undo it all.
 */
export class Account<Env extends ObjectEnv = ObjectEnv> extends DurableOwner<Env> {
  readonly #db:SqlStorage
  readonly #ledger:Ledger
  readonly #live=new Map<string,Live>()
  readonly #supported:boolean

  constructor(ctx:DurableObjectState, env:Env) {
    super(ctx,env)
    this.#db=ctx.storage.sql
    this.#ledger=new Ledger(this.#db)
    this.#supported=ctx.storage.transactionSync(()=>{
      this.#db.exec('CREATE TABLE IF NOT EXISTS account_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID')
      if (Number(this.#meta('oldest') ?? 0)>this.steps.length) return false
      const added=this.steps.slice(Number(this.#meta('schema') ?? 0))
      for (const step of added) this.#db.exec(step.sql)
      if (added.length) {
        this.#setMeta('schema',this.steps.length)
        this.#setMeta('oldest',Math.max(...this.steps.map(s=>s.oldest)))
      }
      return true
    })
  }

  protected get steps():Step[] { return steps }
  // The journal is kept whole. A copy that lags must not stop a customer.
  protected override get backlogCap() { return Number.MAX_SAFE_INTEGER }

  #meta(key:string) {
    return this.#db.exec<{value:string}>('SELECT value FROM account_meta WHERE key=?',key).toArray()[0]?.value
  }
  #setMeta(key:string, value:string|number) {
    this.#db.exec('INSERT OR REPLACE INTO account_meta(key,value) VALUES(?,?)',key,String(value))
  }
  // A clock that steps back cannot reopen a hold, a grant or a period.
  #clock(ts:number) { return Math.max(ts,Number(this.#meta('clock') ?? 0)) }

  /** Each name maps to one object, so a route that is not this object's own is refused. */
  protected override async authorize(route:Route, _op:OwnerOperation) {
    const at={tenant:route.tenant,env:route.env,ns:route.ns,account:route.owner}
    if (this.env.ACCOUNTS.idFromName(objectName(at,route.epoch)).toString()!==this.ctx.id.toString() ||
        route.gen!==route.epoch || route.branch!=='main' || route.variant!=='control') throw Error('fenced')
    if (!this.#supported) refuse('unsupported_schema')
  }
  async #enter({tenant,env,ns,account}:At, epoch:number):Promise<Route> {
    const route={tenant,env,ns,branch:'main',variant:'control',owner:account,gen:epoch,epoch,obj:this.ctx.id.toString()}
    await this.authorize(route,'read')
    return route
  }
  #active(epoch:number) { return epoch===1 || this.#meta('active')!==undefined }
  #serving(epoch:number) {
    const moved=this.#meta('moved')
    if (moved) refuse('moved',{epoch:Number(moved)})
    if (!this.#active(epoch)) refuse('moving')
  }
  /** Refusals are answers. Everything else stays private and means the outcome is unknown. */
  async #answer<T>(work:()=>Promise<T>):Promise<T|Refused> {
    try { return await work() }
    catch (error) {
      if (error instanceof Refusal) return error.answer
      console.error('account',error instanceof Error ? error.message : 'unknown')
      throw Error('unavailable')
    }
  }

  protected override beforeCommit(row:Version) {
    const live=this.#live.get(row.session)
    if (!live) throw Error('forbidden')
    const now=this.#clock(row.ts)
    if (row.event==='activate') {
      if (this.#active(row.epoch) || this.#meta('moved')) throw Error('fenced')
      this.#setMeta('active',row.seq)
    } else {
      // A move can land between the first check and this transaction.
      this.#serving(row.epoch)
      const answer=this.#ledger.run(row.event as Change,JSON.parse(row.data),now,row,live.result)!
      if (answer.ok && answer.replayed) throw new Settled(answer)
      live.answer=answer
    }
    this.#setMeta('clock',now)
    if (live.fault==='before-commit') {
      this.ctx.abort('fault')
      throw Error('fault')
    }
  }

  async change<C extends Change>(at:At, epoch:number, caller:string, call:C, body:Bodies[C], fault?:Fault):Promise<Answer> {
    return this.#answer(async()=>{
      const route=await this.#enter(at,epoch)
      const settled=()=>{
        this.#serving(epoch)
        return this.#ledger.run(call,body,this.#clock(Date.now()))
      }
      const known=settled()
      if (known) return known
      const attempt='attempt' in body ? body.attempt : undefined
      const act=JSON.stringify(attempt===undefined ? [body.id] : [body.id,attempt])
      const [type,id]='grant' in body && call!=='reserve' ? ['grant',body.grant] :
        'meter' in body ? ['meter',body.meter] : ['action',body.id]
      const result=(body as {result?:string}).result
      const session=randomUUID(), live:Live={result,fault}
      if (result!==undefined) await this.#schedulePrune()
      this.#live.set(session,live)
      try {
        await this.mutate(route,{actor:caller,session,act,key:act,step:call==='commit' ? 1 : call==='release' ? 2 : 0,
          type,id,event:call,data:inputOf(body)})
      } catch (error) {
        if (error instanceof Settled) return error.answer
        // A racer wrote this attempt first. Its entry is now settled.
        if (!(error instanceof Error && error.message==='idempotency_conflict')) throw error
      } finally { this.#live.delete(session) }
      if (fault==='after-commit') {
        await this.ctx.storage.sync()
        this.ctx.abort('fault')
      }
      const answer=live.answer ?? settled()
      if (!answer) throw Error('undecided')
      return answer
    })
  }

  async read(at:At, epoch:number) {
    return this.#answer(async()=>{
      const route=await this.#enter(at,epoch)
      const {pending,committed}=await this.inspect(route)
      this.#serving(epoch)
      const now=this.#clock(Date.now())
      return {ok:true as const,at:now,epoch,head:{seq:committed.seq,digest:committed.digest},pending,...this.#ledger.read(now)}
    })
  }

  /** Journal entries after a cursor: first those of earlier epochs, then this one's own. */
  async page(at:At, epoch:number, after:string, limit:number, exporting=false) {
    return this.#answer(async()=>{
      const route=await this.#enter(at,epoch)
      if (!exporting) this.#serving(epoch)
      // A reader ahead of this journal has entries it lacks. Never answer that with an empty page.
      const start=parseCursor(after), known=start.seq==='0' ? start.epoch<=epoch : start.epoch===epoch
        ? BigInt(start.seq)<=BigInt((await this.head(route)).seq) : !!this.#archiveDigest(start)
      if (!known) refuse('invalid_request')
      let rows=this.#archived(after,limit)
      if (!rows.length) rows=await this.history(route,start.epoch===epoch ? start.seq : '0',limit)
      const results:Result[]=[]
      if (exporting) {
        let size=0
        for (const [i,row] of rows.entries()) {
          if (row.event!=='commit') continue
          const {id}=JSON.parse(row.data) as Bodies['commit']
          const kept=this.#db.exec<{result:string}>('SELECT result FROM account_results WHERE id=?',id).toArray()[0]
          if (!kept) continue
          size+=bytes(kept.result)
          if (results.length && size>resultPage) { rows=rows.slice(0,i); break }
          results.push({id,result:kept.result})
        }
      }
      const last=rows.at(-1)
      return {ok:true as const,rows,next:last ? cursorOf(last) : after,...(exporting && {results})}
    })
  }
  #archived(after:string, limit:number):Version[] {
    const {epoch,seq}=parseCursor(after)
    const rows:Version[]=[]
    let size=0
    for (const {version} of this.#db.exec<{version:string}>(
      'SELECT version FROM account_archive WHERE (epoch,pos)>(?,?) ORDER BY epoch,pos LIMIT ?',epoch,Number(seq),limit)) {
      if (rows.length && (size+=bytes(version))>2<<20) break
      rows.push(JSON.parse(version))
    }
    return rows
  }

  async copied(at:At, epoch:number, {through,digest}:Bodies['copied']) {
    return this.#answer(async()=>{
      const route=await this.#enter(at,epoch)
      this.#serving(epoch)
      const cut=parseCursor(through)
      if (cut.epoch>epoch) refuse('invalid_request')
      if (cut.epoch===epoch) {
        try { await this.ack(route,{...route,seq:cut.seq,digest} as Head) }
        catch (error) {
          if (error instanceof Error && error.message==='invalid_head') refuse('invalid_request')
          throw error
        }
      }
      return {ok:true as const,pending:(await this.inspect(route)).pending}
    })
  }

  // Restore. Rows arrive exactly as the earlier epoch sealed them.
  #archiveHead():Cut {
    const row=this.#db.exec<{epoch:number,pos:number,digest:string}>(
      'SELECT epoch,pos,digest FROM account_archive ORDER BY epoch DESC,pos DESC LIMIT 1').toArray()[0]
    return row ? {epoch:row.epoch,seq:String(row.pos),digest:row.digest} : {epoch:1,seq:'0',digest:ZERO}
  }
  #archiveDigest({epoch,seq}:{epoch:number,seq:string}) {
    return this.#db.exec<{digest:string}>('SELECT digest FROM account_archive WHERE epoch=? AND pos=?',epoch,Number(seq)).toArray()[0]?.digest
  }

  async receive(at:At, epoch:number, rows:Version[], results:Result[]) {
    return this.#answer(async()=>{
      await this.#enter(at,epoch)
      if (results.length) await this.#schedulePrune()
      const kept=new Map(results.map(r=>[r.id,r.result]))
      return this.ctx.storage.transactionSync(()=>{
        for (const raw of rows) {
          let row:Version
          try { row=readVersion(raw) } catch { refuse('invalid_export') }
          const last=this.#archiveHead()
          if (row.tenant!==at.tenant || row.env!==at.env || row.ns!==at.ns || row.owner!==at.account ||
              row.branch!=='main' || row.variant!=='control' || row.gen!==row.epoch || row.epoch>=epoch) refuse('invalid_export')
          const known=this.#archiveDigest(row)
          if (known) {
            if (known!==row.digest) refuse('invalid_export')
            continue
          }
          if (this.#active(epoch)) refuse('already_active')
          const first=row.seq==='1' && row.event==='activate'
          if (first ? row.data!==canonical({from:last}) || row.epoch!==last.epoch+1
            : row.epoch!==last.epoch || BigInt(row.seq)!==BigInt(last.seq)+1n || row.prev!==last.digest) refuse('invalid_export')
          this.#db.exec('INSERT INTO account_archive(epoch,pos,digest,version) VALUES(?,?,?,?)',
            row.epoch,Number(row.seq),row.digest,JSON.stringify(row))
          try { this.#replay(row,kept) }
          catch (error) { throw error instanceof Refusal ? new Refusal('invalid_export') : error }
        }
        return {ok:true as const,through:cursorOf(this.#archiveHead())}
      })
    })
  }
  #replay(row:Version, kept?:Map<string,string>) {
    const now=this.#clock(row.ts)
    if (row.event!=='activate') {
      if (!(changes as readonly string[]).includes(row.event)) throw Error('unknown_event')
      const body=JSON.parse(row.data) as Bodies['commit']
      const result=row.event==='commit' ? kept?.get(body.id) : undefined
      if (result!==undefined && sha256(result)!==body.resultHash) refuse('invalid_export')
      const answer=this.#ledger.run(row.event as Change,body,now,row,result)
      if (!answer?.ok || answer.replayed) refuse('invalid_export')
    }
    this.#setMeta('clock',now)
  }

  /** How far the copy held here reaches. */
  async copy(at:At, epoch:number) {
    return this.#answer(async()=>{
      await this.#enter(at,epoch)
      return {ok:true as const,head:this.#archiveHead()}
    })
  }
  /** From here on this object decides nothing. Returns what it had accepted. */
  async seal(at:At, epoch:number, copy:Cut) {
    return this.#answer(async()=>{
      const route=await this.#enter(at,epoch)
      if (!this.#active(epoch)) refuse('moving')
      const own=this.#db.exec<{pos:string,digest:string}>('SELECT pos,digest FROM owner_versions WHERE pos<=? ORDER BY pos DESC LIMIT 1',
        (copy.epoch===epoch ? copy.seq : '0').padStart(20,'0')).toArray()[0]
      // Stop serving only for a copy that has begun and is of this journal.
      // One that runs past a damaged original is checked by activate().
      if (!own && this.#db.exec('SELECT 1 FROM owner_versions LIMIT 1').toArray().length) refuse('import_incomplete')
      if (own && BigInt(own.pos)===BigInt(copy.seq) && own.digest!==copy.digest) refuse('invalid_export')
      this.#setMeta('moved',epoch+1)
      const {seq,digest}=await this.head(route)
      return {ok:true as const,head:{epoch,seq,digest}}
    })
  }
  /** Start deciding, if nothing the sealed epoch accepted is missing here. */
  async activate(at:At, epoch:number, sealed:Cut) {
    return this.#answer(async()=>{
      const route=await this.#enter(at,epoch)
      if (!this.#active(epoch)) {
        if (sealed.seq!=='0') {
          const known=this.#archiveDigest(sealed)
          if (!known) refuse('import_incomplete')
          if (known!==sealed.digest) refuse('invalid_export')
        }
        const session=randomUUID()
        this.#live.set(session,{})
        try {
          // The copy can be longer than a damaged original, never shorter.
          const from=sealed.seq==='0' && this.#archiveHead().seq==='0' ? sealed : this.#archiveHead()
          await this.mutate(route,{actor:'system:restore',session,act:'activate',key:'activate',step:0,
            type:'account',id:'epoch',event:'activate',data:canonical({from})})
        } finally { this.#live.delete(session) }
      }
      return {ok:true as const,epoch}
    })
  }

  /** Replay the whole journal into empty tables, compare, and undo it. */
  async check(at:At, epoch:number) {
    return this.#answer(async()=>{
      await this.#enter(at,epoch)
      const hash=()=>createHash('sha256')
      const live=this.#ledger.digests(hash)
      let rebuilt:Record<string,string>={}
      try {
        this.ctx.storage.transactionSync(()=>{
          this.#ledger.clear()
          this.#db.exec("DELETE FROM account_meta WHERE key='clock'")
          let after='0:0'
          for (let rows;(rows=this.#archived(after,200)).length;after=cursorOf(rows.at(-1)!)) for (const row of rows) this.#replay(readVersion(row))
          // The owner's own table, read directly because this transaction cannot wait.
          for (let pos='';;) {
            const rows=this.#db.exec<{pos:string,version:string}>('SELECT pos,version FROM owner_versions WHERE pos>? ORDER BY pos LIMIT 200',pos).toArray()
            if (!rows.length) break
            for (const row of rows) this.#replay(readVersion(JSON.parse(row.version)))
            pos=rows.at(-1)!.pos
          }
          rebuilt=this.#ledger.digests(hash)
          throw new Settled({ok:false,reason:'undo'})
        })
      } catch (error) { if (!(error instanceof Settled)) throw error }
      return {ok:true as const,equal:canonical(live)===canonical(rebuilt),live,rebuilt}
    })
  }

  // Only results are ever removed.
  async #schedulePrune() {
    if (await this.ctx.storage.getAlarm()===null) await this.ctx.storage.setAlarm(Date.now()+keep)
  }
  override async alarm() {
    if (!this.#supported) return
    this.#db.exec('DELETE FROM account_results WHERE id IN (SELECT id FROM account_results WHERE at<=? ORDER BY at LIMIT 100)',Date.now()-keep)
    const next=this.#db.exec<{at:number|null}>('SELECT min(at) AS at FROM account_results').one().at
    if (next!==null) await this.ctx.storage.setAlarm(Math.max(Date.now()+1000,next+keep))
  }
}
