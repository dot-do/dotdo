import {DurableObject} from 'cloudflare:workers'
import {canonical, routeKey, scopeKey, sha256, validateRoute, type Route, type Head, type Scope} from 'digital-objects/durable-contract'
import {identity, type Space} from './definition.ts'
import type {Env} from './worker.ts'
import type {Pin} from './projection/model.ts'

export interface Recovery {
  id: string
  phase: 'prepared' | 'fenced' | 'staged' | 'published' | 'active'
  commit: string
  source: Head
  expected: Head
  archive: string
  replay: string
  newRoute: Route
  newName: string
  staged?: Head
  result?: Pin
}

// Registry, observations and projected indexes have different trust and retention boundaries.
// A restore cannot manufacture its own authority from the recovered owner's SQLite database.
export class Registry extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx,env)
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS spaces(scope TEXT PRIMARY KEY, roster TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS routes(k TEXT PRIMARY KEY, route TEXT NOT NULL, name TEXT NOT NULL,
        desired TEXT NOT NULL, created INTEGER NOT NULL, audited TEXT);
      CREATE TABLE IF NOT EXISTS read_flags(scope TEXT, kind TEXT, pin TEXT, PRIMARY KEY(scope,kind));
      CREATE TABLE IF NOT EXISTS recoveries(id TEXT PRIMARY KEY, scope TEXT NOT NULL, active INTEGER NOT NULL, record TEXT NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS restoring ON recoveries(scope) WHERE active=0;
      CREATE TABLE IF NOT EXISTS retired(k TEXT, epoch INTEGER, record TEXT NOT NULL, PRIMARY KEY(k,epoch));
      CREATE TABLE IF NOT EXISTS observations(k TEXT, epoch INTEGER, seen INTEGER, colo TEXT, runtime TEXT, operations INTEGER,
        PRIMARY KEY(k,epoch,seen,colo));
    `)
  }
  private key(r: Pick<Route,'owner'|'tenant'|'env'|'ns'|'branch'|'variant'>) {
    return JSON.stringify([scopeKey(r),r.owner])
  }
  private lookup(key: string) {
    return this.ctx.storage.sql.exec<{route:string}>('SELECT route FROM routes WHERE k=?',key).toArray()[0]?.route
  }
  private gate(scope:Scope, restoreId?:string) {
    const pending = this.ctx.storage.sql.exec<{id:string}>(
      'SELECT id FROM recoveries WHERE scope=? AND active=0',scopeKey(scope)).toArray()[0]
    if (pending?.id !== restoreId) throw Error('restore_in_progress')
  }
  checkReadable(spaces:Scope[]) {
    for (const space of spaces) this.gate(space)
  }
  // Recheck every scope after file reads. A restore can start while a
  // default query is in flight. A prepared generation stays unobservable
  // through explicit pins until the independent activation checks succeed.
  verifyRead(pins:Pin[],historical:boolean) {
    for (const {scope,heads} of pins) {
      if (!historical) {
        this.gate(scope)
        continue
      }
      const pending=this.ctx.storage.sql.exec<{record:string}>(
        'SELECT record FROM recoveries WHERE scope=? AND active=0',scopeKey(scope)).toArray()[0]
      if (!pending) continue
      const {newRoute}=JSON.parse(pending.record) as Recovery
      if (heads.some(h=>h.owner===newRoute.owner && h.gen>=newRoute.gen)) throw Error('restore_in_progress')
    }
  }
  writable(route:Route) {
    this.gate(route)
    this.verify(route)
  }
  authorizePublish(space:Space, heads:Head[], restoreId?:string) {
    this.gate(space,restoreId)
    for (const head of heads) this.verify(head)
    if (restoreId) {
      const job = this.recovery(restoreId)
      if (!job?.staged || !heads.some(h=>canonical(h)===canonical(job.staged))) throw Error('restore_incomplete')
    }
  }
  resolve(space: Space, owner: string, restoreId?:string): Route {
    this.gate(space,restoreId)
    if (!space.owners.includes(owner)) throw Error('unknown_owner')
    const sql = this.ctx.storage.sql
    const key = this.key({...space,owner})
    const roster = canonical([space.order,space.owners])
    return this.ctx.storage.transactionSync(()=>{
      const existing = sql.exec<{roster:string}>('SELECT roster FROM spaces WHERE scope=?',scopeKey(space)).toArray()[0]
      if (existing && existing.roster !== roster) throw Error('roster_change_requires_migration')
      if (!existing) sql.exec('INSERT INTO spaces VALUES(?,?)',scopeKey(space),roster)
      const route = this.lookup(key)
      if (route) return JSON.parse(route)
      const name = sha256(canonical([key,1]))
      const initial = {...identity(space),owner,gen:1,epoch:1,obj:this.env.OWNERS.idFromName(name).toString()}
      validateRoute(initial)
      sql.exec('INSERT INTO routes(k,route,name,desired,created) VALUES(?,?,?,?,?)',
        key,canonical(initial),name,space.placement || 'auto',Date.now())
      return initial
    })
  }
  verify(route: Route) {
    const entry = this.lookup(this.key(route))
    if (!entry || routeKey(JSON.parse(entry))!==routeKey(route)) throw Error('fenced')
    return true
  }
  observe(route: Route, seen: number, colo: string, audited?: Head) {
    this.verify(route)
    const key = this.key(route)
    const sql = this.ctx.storage.sql
    sql.exec(`INSERT INTO observations VALUES(?,?,?,?,'workerd',1)
      ON CONFLICT(k,epoch,seen,colo) DO UPDATE SET operations=operations+1`,key,route.epoch,seen,colo)
    if (audited) {
      if (routeKey(audited)!==routeKey(route)) throw Error('fenced')
      const prior = sql.exec<{audited:string|null}>('SELECT audited FROM routes WHERE k=?',key).one().audited
      if (!prior || BigInt(JSON.parse(prior).seq)<BigInt(audited.seq)) {
        sql.exec('UPDATE routes SET audited=? WHERE k=?',canonical(audited),key)
      }
    }
  }
  setReadPin(space: Space, kind:string, commit:string|null, expected:string|null) {
    this.gate(space)
    if (!['point','where','outgoing','incoming'].includes(kind) ||
        (commit!==null && !/^[a-f0-9]{64}$/.test(commit))) throw Error('invalid_flag')
    this.ctx.storage.transactionSync(()=>{
      const [current] = this.readPins([space],kind)
      if (current!==expected) throw Error('flag_conflict')
      this.ctx.storage.sql.exec('INSERT OR REPLACE INTO read_flags VALUES(?,?,?)',scopeKey(space),kind,commit)
    })
    return {kind,commit}
  }
  readPins(spaces: Space[],kind:string) {
    return spaces.map(space=>this.ctx.storage.sql.exec<{pin:string|null}>(
      'SELECT pin FROM read_flags WHERE scope=? AND kind=?',scopeKey(space),kind).toArray()[0]?.pin ?? null)
  }
  recovery(id:string):Recovery|undefined {
    const row = this.ctx.storage.sql.exec<{record:string}>('SELECT record FROM recoveries WHERE id=?',id).toArray()[0]
    return row && JSON.parse(row.record)
  }
  private save(job:Recovery) {
    this.ctx.storage.sql.exec('UPDATE recoveries SET record=?, active=? WHERE id=?',
      canonical(job),Number(job.phase==='active'),job.id)
    return job
  }
  beginRecovery(space:Space, plan:Pick<Recovery,'id'|'expected'|'archive'|'replay'|'source'|'commit'>):Recovery {
    return this.ctx.storage.transactionSync(()=>{
      const existing = this.recovery(plan.id)
      if (existing) return existing
      this.gate(space)
      const sql = this.ctx.storage.sql
      const old = plan.expected
      const k = this.key(old)
      this.verify(old)
      const current = sql.exec<{audited:string|null}>('SELECT audited FROM routes WHERE k=?',k).one()
      if (current.audited!==canonical(old)) throw Error('unaudited_head')
      if (sql.exec('SELECT 1 FROM read_flags WHERE scope=? AND pin IS NOT NULL',scopeKey(space)).toArray().length)
        throw Error('rollback_active')
      const newName = sha256(canonical([k,old.epoch+1,plan.id]))
      const newRoute = {...identity(old),owner:old.owner,gen:old.gen+1,epoch:old.epoch+1,
        obj:this.env.OWNERS.idFromName(newName).toString()}
      validateRoute(newRoute)
      const job:Recovery = {...plan,phase:'prepared',newName,newRoute}
      sql.exec('INSERT INTO recoveries VALUES(?,?,0,?)',job.id,scopeKey(space),canonical(job))
      return job
    })
  }
  // A foreground commit may race the initial audit. Only a definitive
  // local refusal to fence the exact cut permits dropping a prepared intent.
  refuseFence(id:string) {
    if (this.recovery(id)?.phase==='prepared') this.ctx.storage.sql.exec('DELETE FROM recoveries WHERE id=?',id)
  }
  rotate(id:string, fenced:Head):Recovery {
    return this.ctx.storage.transactionSync(()=>{
      const job = this.recovery(id)
      if (!job || canonical(job.expected)!==canonical(fenced)) throw Error('invalid_fence')
      if (job.phase!=='prepared') return job
      this.verify(fenced)
      const k = this.key(fenced)
      const sql = this.ctx.storage.sql
      const old = sql.exec('SELECT name,desired,created FROM routes WHERE k=?',k).one()
      const now = Date.now()
      sql.exec('INSERT INTO retired VALUES(?,?,?)', k, fenced.epoch, canonical({...old,retiredAt:now,
        audited:fenced,archive:job.archive,restoreId:id,restoredCommit:job.commit}))
      sql.exec('UPDATE routes SET route=?,name=?,created=?,audited=NULL WHERE k=?',
        canonical(job.newRoute),job.newName,now,k)
      return this.save({...job,phase:'fenced'})
    })
  }
  staged(id:string, head:Head) {
    const job = this.recovery(id)
    if (!job || routeKey(job.newRoute)!==routeKey(head) || job.source.seq!==head.seq) throw Error('invalid_restore')
    if (job.phase!=='fenced') return job
    this.verify(head)
    return this.save({...job,phase:'staged',staged:head})
  }
  published(id:string, pin:Pin) {
    const job = this.recovery(id)
    if (!job?.staged || !pin.heads.some(h=>canonical(h)===canonical(job.staged))) throw Error('invalid_restore')
    if (job.phase!=='staged') return job
    const {audited} = this.ctx.storage.sql.exec<{audited:string}>('SELECT audited FROM routes WHERE k=?',
      this.key(job.newRoute)).one()
    if (audited!==canonical(job.staged)) throw Error('unaudited_head')
    return this.save({...job,phase:'published',result:pin})
  }
  activate(id:string) {
    const job = this.recovery(id)
    if (!job?.result || !job.staged) throw Error('restore_incomplete')
    if (job.phase==='published') {
      this.verify(job.staged)
      this.save({...job,phase:'active'})
    }
    return job.result
  }
  archived(head:Head) {
    const old = this.ctx.storage.sql.exec<{record:string}>('SELECT record FROM retired WHERE k=? AND epoch=?',
      this.key(head),head.epoch).toArray()[0]
    if (!old) throw Error('missing_restore_source')
    const {audited,archive} = JSON.parse(old.record) as {audited:Head,archive:string}
    if (routeKey(head)!==routeKey(audited)) throw Error('fenced')
    return archive
  }
  inventory(space: Space) {
    const sql = this.ctx.storage.sql
    const pending = sql.exec<{record:string}>('SELECT record FROM recoveries WHERE scope=? AND active=0',
      scopeKey(space)).toArray()[0]
    return space.owners.map(owner=>{
      const key = this.key({...space,owner})
      const record = sql.exec('SELECT * FROM routes WHERE k=?',key).toArray()[0]
      if (!record) return {owner,active:false}
      const observations = sql.exec('SELECT * FROM observations WHERE k=? ORDER BY seen DESC LIMIT 100',key).toArray()
      const retired = sql.exec<{record:string}>('SELECT record FROM retired WHERE k=? ORDER BY epoch',key)
        .toArray().map(r=>JSON.parse(r.record))
      return {...record,active:!pending,retired,...(pending && {restore:JSON.parse(pending.record)}),
        route:JSON.parse(String(record.route)),
        audited:record.audited ? JSON.parse(String(record.audited)):null,observations}
    })
  }
}
export function registry(env:Env) {
  return env.REGISTRY.getByName('dotdo-routes-v1')
}
export async function assertWritable(env:Env, route:Route) {
  await registry(env).writable(route)
}
export async function resolveOwner(env:Env, space:Space, owner:string, restoreId?:string) {
  const route = await registry(env).resolve(space,owner,restoreId)
  const stub = env.OWNERS.get(env.OWNERS.idFromString(route.obj),{locationHint:space.placement})
  return {route,stub}
}
