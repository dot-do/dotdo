import {DurableObject} from 'cloudflare:workers'
import {canonical, routeKey, scopeKey, sha256, validateRoute, type Route, type Head} from 'digital-objects/durable-contract'
import {identity, type Space} from './definition.ts'
import type {Env} from './worker.ts'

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
  resolve(space: Space, owner: string): Route {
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
  inventory(space: Space) {
    const sql = this.ctx.storage.sql
    return space.owners.map(owner=>{
      const key = this.key({...space,owner})
      const record = sql.exec('SELECT * FROM routes WHERE k=?',key).toArray()[0]
      if (!record) return {owner,active:false}
      const observations = sql.exec('SELECT * FROM observations WHERE k=? ORDER BY seen DESC LIMIT 100',key).toArray()
      return {...record,active:true,route:JSON.parse(String(record.route)),
        audited:record.audited ? JSON.parse(String(record.audited)):null,observations}
    })
  }
}
export function registry(env:Env) {
  return env.REGISTRY.getByName('dotdo-routes-v1')
}
export async function resolveOwner(env:Env, space:Space, owner:string) {
  const route = await registry(env).resolve(space,owner)
  const stub = env.OWNERS.get(env.OWNERS.idFromString(route.obj),{locationHint:space.placement})
  return {route,stub}
}
