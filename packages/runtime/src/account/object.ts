import {randomUUID} from 'node:crypto'
import {DurableOwner, type OwnerOperation} from 'digital-objects/durable-worker'
import {canonical, readVersion, sha256, ZERO, type Head, type Route, type Version} from 'digital-objects/durable-contract'
import {
  bytes, changes, cursorOf, inputOf, objectName, parseCursor, Refusal, refuse,
  type Answer, type At, type Bodies, type Change, type CommitReceipt, type Cut, type Refused, type Result, type Start,
} from './contract.ts'
import {derived, Ledger, steps, type Step} from './ledger.ts'

export type Fault = 'before-commit'|'after-commit'
export interface ObjectEnv { ACCOUNTS: {idFromName(name:string):DurableObjectId, getByName(name:string):unknown} }
type Live = {answer?:Answer, result?:string, fault?:Fault, copy?:string}
type Stored = {seq:string, digest:string, version:string}
/** Who the sealed epoch gave way to: that copy's id, and whether it is known to have started. */
type Seal = {copy:string, started:boolean}
/** How far a check has got. Kept in storage, so it survives a restart. */
type Progress = {schema:number, last:Cut, clock:number, table:number, after:SqlStorageValue[]}

const keep = 48*3_600_000
const resultPage = 1<<20
const pauseMs = 3000
const padded = (seq:string) => seq.padStart(20,'0')

/** The journal's own time, never earlier than the entry before it. */
function timeOf(row:Version, clock:number) {
  return Math.max(row.ts,clock,Number(row.session.match(/@(\d{1,15})$/)?.[1] ?? 0))
}
function follows(last:Cut, row:Version) {
  if (row.seq==='1' && row.event==='activate') {
    return row.epoch===last.epoch+1 && canonical(JSON.parse(row.data).from)===canonical(last)
  }
  return row.epoch===last.epoch && BigInt(row.seq)===BigInt(last.seq)+1n && row.prev===last.digest
}
const start:Cut = {epoch:1,seq:'0',digest:ZERO}
const cutOf = ({epoch,seq,digest}:Cut):Cut => ({epoch,seq,digest})

/** The clock stepped back while this call waited. Decide again with the later time. */
class Stale extends Error {}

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
  // Once an answer has depended on a time, no later answer may use an earlier one.
  #seen=0
  #paused=false
  #placed=false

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
      if (this.#meta('counted')!==this.#applied()) {
        this.#ledger.recount(Number(this.#meta('clock') ?? 0))
        this.#setMeta('counted',this.#applied())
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
  #now(ts=Date.now()) { return this.#seen=Math.max(ts,this.#seen,Number(this.#meta('clock') ?? 0)) }
  /** The last entry the totals include. An older build moves the journal without it. */
  #applied() {
    const own=this.#db.exec<{pos:string}>('SELECT pos FROM owner_versions ORDER BY pos DESC LIMIT 1').toArray()[0]
    return own ? own.pos : cursorOf(this.#archiveHead())
  }
  #head(epoch:number):Cut {
    const own=this.#db.exec<{pos:string,digest:string}>('SELECT pos,digest FROM owner_versions ORDER BY pos DESC LIMIT 1').toArray()[0]
    return own ? {epoch,seq:BigInt(own.pos).toString(),digest:own.digest} : {epoch,seq:'0',digest:ZERO}
  }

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
  /**
   * An epoch without entries is new, or has lost its storage. In that case the
   * next epoch may have taken over, or be about to, so ask before starting afresh.
   */
  async #place(at:At, epoch:number) {
    if (this.#placed || this.#meta('moved') || this.#head(epoch).seq!=='0') return
    const next=await (this.env.ACCOUNTS.getByName(objectName(at,epoch+1)) as Account).holding(at,epoch+1,[])
    if (!next.ok) refuse(next.reason)
    if (next.start || next.moved) this.#setMeta('moved',epoch+1)
    else if (!next.claimed) this.#placed=true
    else if (epoch===1) refuse('moving')
  }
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
    const now=timeOf(row,0)
    if (now<this.#now(0)) throw new Stale()
    if (row.event==='activate') {
      if (this.#active(row.epoch) || this.#meta('moved') || this.#copyId(false)!==live.copy ||
          !follows(this.#archiveHead(),row)) refuse('import_incomplete')
      this.#setMeta('active',row.seq)
    } else {
      // A move can land between the first check and this transaction.
      this.#serving(row.epoch)
      if (this.#paused) refuse('moving')
      const answer=this.#ledger.run(row.event as Change,JSON.parse(row.data),now,{row,result:live.result})!
      if (answer.ok && answer.replayed) throw new Settled(answer)
      live.answer=answer
    }
    this.#setMeta('clock',now)
    this.#setMeta('counted',padded(row.seq))
    if (live.fault==='before-commit') {
      this.ctx.abort('fault')
      throw Error('fault')
    }
  }

  async change<C extends Change>(at:At, epoch:number, caller:string, call:C, body:Bodies[C], fault?:Fault):Promise<Answer> {
    return this.#answer(async()=>{
      const route=await this.#enter(at,epoch)
      await this.#place(at,epoch)
      const result=(body as {result?:string}).result
      if (result!==undefined) await this.#schedulePrune()
      const answer=await this.#settle(route,caller,call,body,fault)
      // The first try may have left its result out. The same 48 hours apply.
      if (result!==undefined && answer.ok && answer.replayed) {
        const {at:committed}=answer.receipt as CommitReceipt
        if (committed+keep>this.#now()) this.#ledger.keep(body.id,result,committed)
      }
      return answer
    })
  }
  async #settle<C extends Change>(route:Route, caller:string, call:C, body:Bodies[C], fault?:Fault):Promise<Answer> {
    const attempt='attempt' in body ? body.attempt : undefined
    const act=JSON.stringify(attempt===undefined ? [body.id] : [body.id,attempt])
    const [type,id]='grant' in body && call!=='reserve' ? ['grant',body.grant] :
      'meter' in body ? ['meter',body.meter] : ['action',body.id]
    for (let tries=0;tries<5;tries++) {
      this.#serving(route.epoch)
      const now=this.#now()
      const known=this.#ledger.run(call,body,now)
      if (known) return known
      // In its own transaction, so that a refusal does not undo it and repeat the work.
      if (call==='reserve' && this.#ledger.stale(now)) this.ctx.storage.transactionSync(()=>{
        this.#ledger.sweep(now)
        this.#setMeta('clock',now)
      })
      // The journal must hold the time that decides. Its own is earlier after a step back.
      const session=randomUUID()+(now>Date.now() ? '@'+now : '')
      const live:Live={result:(body as {result?:string}).result,fault}
      this.#live.set(session,live)
      try {
        await this.mutate(route,{actor:caller,session,act,key:act,step:call==='commit' ? 1 : call==='release' ? 2 : 0,
          type,id,event:call,data:inputOf(body)})
      } catch (error) {
        if (error instanceof Settled) return error.answer
        // A racer wrote this attempt first. Its entry is now settled.
        if (!(error instanceof Stale) && !(error instanceof Error && error.message==='idempotency_conflict')) throw error
      } finally { this.#live.delete(session) }
      if (!live.answer) continue
      if (fault==='after-commit') {
        await this.ctx.storage.sync()
        this.ctx.abort('fault')
      }
      return live.answer
    }
    throw Error('undecided')
  }

  async read(at:At, epoch:number) {
    return this.#answer(async()=>{
      const route=await this.#enter(at,epoch)
      await this.#place(at,epoch)
      const {pending,committed}=await this.inspect(route)
      this.#serving(epoch)
      const now=this.#now()
      return {ok:true as const,at:now,epoch,head:{seq:committed.seq,digest:committed.digest},pending,
        storedBytes:this.#db.databaseSize,...this.#ledger.read(now)}
    })
  }

  /** Journal entries after a cursor: first those of earlier epochs, then this one's own. */
  async page(at:At, epoch:number, after:string, limit:number, exporting=false) {
    return this.#answer(async()=>{
      const route=await this.#enter(at,epoch)
      if (!exporting) {
        await this.#place(at,epoch)
        this.#serving(epoch)
      }
      // A reader ahead of this journal has entries it lacks. Never answer that with an empty page.
      const from=parseCursor(after), known=from.seq==='0' ? from.epoch<=epoch : from.epoch===epoch
        ? BigInt(from.seq)<=BigInt(this.#head(epoch).seq) : !!this.#archiveDigest(from)
      if (!known) refuse('invalid_request')
      let rows=this.#archived(after,limit)
      if (!rows.length) rows=await this.history(route,from.epoch===epoch ? from.seq : '0',limit)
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
      const last=rows.at(-1), head=this.#head(epoch)
      return {ok:true as const,rows,next:last ? cursorOf(last) : after,head:cursorOf(head),digest:head.digest,...(exporting && {results})}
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
    return row ? {epoch:row.epoch,seq:String(row.pos),digest:row.digest} : start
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
        if (!this.#active(epoch)) this.#copyId(true)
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
          if (!follows(last,row)) refuse('invalid_export')
          this.#db.exec('INSERT INTO account_archive(epoch,pos,digest,version) VALUES(?,?,?,?)',
            row.epoch,Number(row.seq),row.digest,JSON.stringify(row))
          const clock=timeOf(row,Number(this.#meta('clock') ?? 0))
          this.#replay(this.#ledger,row,clock,kept)
          this.#setMeta('clock',clock)
        }
        this.#setMeta('counted',this.#applied())
        return {ok:true as const,through:cursorOf(this.#archiveHead())}
      })
    })
  }
  /** An accepted entry must be accepted again, or this is not the journal that made it. */
  #replay(ledger:Ledger, row:Version, now:number, kept?:Map<string,string>) {
    if (row.event==='activate') return
    if (!(changes as readonly string[]).includes(row.event)) throw Error('unknown_event')
    const body=JSON.parse(row.data) as Bodies['commit']
    const result=row.event==='commit' ? kept?.get(body.id) : undefined
    if (result!==undefined && sha256(result)!==body.resultHash) refuse('invalid_export')
    let answer:Answer|null=null
    try { answer=ledger.run(row.event as Change,body,now,{row,result,replaying:true}) }
    catch (error) { if (!(error instanceof Refusal)) throw error }
    if (!answer?.ok || answer.replayed) refuse('invalid_export')
  }

  // A move, in steps the entrypoint drives. See move.ts for their order.
  #sealed() { return JSON.parse(this.#meta('seal') ?? 'null') as Seal|null }
  /** Tells this copy from a later one in the same place. Losing the storage loses it. */
  #copyId(make:boolean) {
    const id=this.#meta('copy') ?? ''
    if (id || !make) return id
    this.#setMeta('copy',randomUUID())
    return this.#meta('copy')!
  }
  #start():Start|undefined {
    const first=this.#db.exec<{version:string}>('SELECT version FROM owner_versions ORDER BY pos LIMIT 1').toArray()[0]
    const row=first && JSON.parse(first.version) as Version
    return row?.event==='activate' ? JSON.parse(row.data) : undefined
  }
  /** The last entry accepted here, the epoch before it that this one continues, and who it gave way to. */
  async tip(at:At, epoch:number) {
    return this.#answer(async()=>{
      await this.#enter(at,epoch)
      if (!this.#active(epoch)) refuse('moving')
      return {ok:true as const,head:this.#head(epoch),base:this.#archiveHead(),moved:!!this.#meta('moved'),seal:this.#sealed()}
    })
  }
  /** What this epoch holds of earlier ones, how it started if it has, and its digest at each position asked for. */
  async holding(at:At, epoch:number, cuts:{epoch:number,seq:string}[]) {
    return this.#answer(async()=>{
      await this.#enter(at,epoch)
      const head=this.#archiveHead()
      // An earlier build may have made this copy, without an id.
      const copy=this.#copyId(head.seq!=='0')
      return {ok:true as const,start:this.#start(),moved:!!this.#meta('moved'),claimed:!!this.#meta('claimed'),copy,head,digests:cuts.map(cut=>this.#digestAt(epoch,cut))}
    })
  }
  #digestAt(epoch:number, cut:{epoch:number,seq:string}) {
    if (cut.seq==='0') return ZERO
    if (cut.epoch!==epoch) return this.#archiveDigest(cut) ?? null
    return this.#db.exec<{digest:string}>('SELECT digest FROM owner_versions WHERE pos=?',padded(cut.seq)).toArray()[0]?.digest ?? null
  }
  /** Hold off changes while the last entries are copied. It ends by itself. */
  async pause(at:At, epoch:number) {
    return this.#answer(async()=>{
      await this.#enter(at,epoch)
      if (!this.#paused) setTimeout(()=>{ this.#paused=false },pauseMs)
      this.#paused=true
      return {ok:true as const}
    })
  }
  /** Say that this copy is about to take over, in case the original loses its storage once it is sealed. */
  async claim(at:At, epoch:number) {
    return this.#answer(async()=>{
      await this.#enter(at,epoch)
      this.#setMeta('claimed',1)
      return {ok:true as const}
    })
  }
  /**
   * Decide nothing from here on, provided that `head` is still the last entry.
   * Once sealed, only the same copy may be started without naming where, and
   * only if it never was: otherwise it may have accepted entries of its own.
   */
  async seal(at:At, epoch:number, head:Cut, seal:Seal, named:boolean) {
    return this.#answer(async()=>{
      await this.#enter(at,epoch)
      return this.ctx.storage.transactionSync(()=>{
        if (!this.#active(epoch)) refuse('moving')
        if (canonical(this.#head(epoch))!==canonical(cutOf(head))) refuse('head_moved')
        const before=this.#sealed()
        if (!named && this.#meta('moved') && (!seal.copy || before?.copy!==seal.copy || before.started)) refuse('head_moved')
        this.#setMeta('moved',epoch+1)
        this.#setMeta('seal',JSON.stringify(seal))
        return {ok:true as const}
      })
    })
  }
  /** Start deciding, if this copy still ends exactly where it was said to. Checked with the entry that starts it. */
  async activate(at:At, epoch:number, copy:string, first:Start) {
    return this.#answer(async()=>{
      const route=await this.#enter(at,epoch)
      await this.#place(at,epoch)
      if (this.#meta('moved')) refuse('moved',{epoch:epoch+1})
      const now=this.#now(), session=randomUUID()+(now>Date.now() ? '@'+now : '')
      this.#live.set(session,{copy})
      try {
        await this.mutate(route,{actor:'system:restore',session,act:'activate',key:'activate',step:0,
          type:'account',id:'epoch',event:'activate',data:canonical(first)})
      } catch (error) {
        // Another move started it, from somewhere else or with another loss.
        if (error instanceof Error && error.message==='idempotency_conflict') refuse('already_active')
        throw error
      } finally { this.#live.delete(session) }
      return {ok:true as const}
    })
  }
  /** Empty an epoch that has never served, so another copy can be imported. */
  async discard(at:At, epoch:number) {
    return this.#answer(async()=>{
      await this.#enter(at,epoch)
      return this.ctx.storage.transactionSync(()=>{
        if (this.#active(epoch) || this.#meta('moved') || this.#head(epoch).seq!=='0') refuse('already_active')
        this.#drop('account_')
        this.#drop('check_')
        for (const step of this.steps) this.#db.exec(step.sql)
        this.#db.exec("DELETE FROM account_meta WHERE key NOT IN ('schema','oldest','copy')")
        this.#setMeta('counted',this.#applied())
        this.#seen=0
        return {ok:true as const}
      })
    })
  }
  #drop(prefix:'account_'|'check_') {
    const tables=this.#db.exec<{name:string}>("SELECT name FROM sqlite_master WHERE type='table' AND substr(name,1,?)=? AND name<>'account_meta'",
      prefix.length,prefix).toArray()
    for (const {name} of tables) this.#db.exec('DROP TABLE '+name)
  }

  /**
   * One bounded step of a check. It replays the journal into a second set of
   * tables, catches up with whatever was accepted meanwhile, then compares one
   * page at a time. Each step is a transaction, so customers wait for one step.
   */
  async check(at:At, epoch:number) {
    return this.#answer(async()=>{
      await this.#enter(at,epoch)
      return this.ctx.storage.transactionSync(()=>{
        const saved=this.#meta('check')
        const at=saved && JSON.parse(saved) as Progress
        if (!at || at.schema!==this.steps.length) {
          this.#drop('check_')
          for (const step of this.steps) this.#db.exec(step.sql.replaceAll('account_','check_'))
          this.#setMeta('check',JSON.stringify({schema:this.steps.length,last:start,clock:0,table:0,after:[]} satisfies Progress))
          return {ok:true as const,done:false as const,through:'0:0'}
        }
        const end=(found:{equal:true}|{equal:false,problem:string})=>{
          this.#drop('check_')
          this.#db.exec("DELETE FROM account_meta WHERE key='check'")
          return {ok:true as const,done:true as const,through:cursorOf(at.last),...found}
        }
        const shadow=new Ledger(this.#db,'check_')
        const rows=this.#stored(epoch,at.last)
        for (const {seq,digest,version} of rows) {
          let row:Version
          try { row=readVersion(JSON.parse(version)) } catch { return end({equal:false,problem:'journal'}) }
          if (row.seq!==seq || row.digest!==digest || !follows(at.last,row)) return end({equal:false,problem:'journal'})
          at.clock=timeOf(row,at.clock)
          try { this.#replay(shadow,row,at.clock) }
          catch (error) {
            if (error instanceof Refusal) return end({equal:false,problem:'journal'})
            throw error
          }
          at.last=cutOf(row)
        }
        // Compare only when both sides have seen the same entries.
        if (!this.#stored(epoch,at.last,1).length) {
          if (at.table===derived.length) return end(this.#ledger.counts(this.#now()) ? {equal:true} : {equal:false,problem:'held'})
          // A newer build may have added columns to the live tables. Compare those this one knows.
          const replayed=shadow.rows(at.table,at.after), live=this.#ledger.rows(at.table,at.after,replayed.columns)
          if (live.text!==replayed.text) return end({equal:false,problem:live.name})
          at.after=live.next ?? []
          if (!live.next) at.table++
        }
        this.#setMeta('check',JSON.stringify(at))
        return {ok:true as const,done:false as const,through:cursorOf(at.last)}
      })
    })
  }
  /** Raw entries after a position, earlier epochs first. At most 250, and about 1 MiB. */
  #stored(epoch:number, {epoch:after,seq}:Cut, limit=250):Stored[] {
    const rows:Stored[]=[]
    let size=0
    const take=(cursor:Iterable<{pos:string|number,digest:string,version:string}>)=>{
      for (const {pos,digest,version} of cursor) {
        rows.push({seq:BigInt(pos).toString(),digest,version})
        if (rows.length>=limit || (size+=version.length)>1<<20) return
      }
    }
    if (after<epoch) take(this.#db.exec<{pos:number,digest:string,version:string}>(
      'SELECT pos,digest,version FROM account_archive WHERE (epoch,pos)>(?,?) ORDER BY epoch,pos LIMIT ?',after,Number(seq),limit))
    if (!rows.length) take(this.#db.exec<{pos:string,digest:string,version:string}>(
      'SELECT pos,digest,version FROM owner_versions WHERE pos>? ORDER BY pos LIMIT ?',after===epoch ? padded(seq) : '',limit))
    return rows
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
