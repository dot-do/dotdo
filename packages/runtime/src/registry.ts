import {DurableObject} from 'cloudflare:workers'
import {canonical, routeKey, scopeKey, sha256, validateHead, validateRoute, type Route, type Head, type Scope} from 'digital-objects/durable-contract'
import {MeteredSql} from 'digital-objects/durable-worker'
import {identity, type Space} from './definition.ts'
import type {Env} from './worker.ts'
import {head as position} from './projection/audit.ts'
import type {Pin} from './projection/model.ts'
import type {Sample} from './telemetry-model.ts'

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

function maximum(current:Head|null,next:Head|null):Head|null {
  if (current && next && current.seq===next.seq && current.digest!==next.digest) throw Error('owner_rollback')
  return next && (!current || BigInt(next.seq)>BigInt(current.seq)) ? next : current
}

// Registry, observations and projected indexes have different trust and retention boundaries.
// A restore cannot manufacture its own authority from the recovered owner's SQLite database.
export class Registry extends DurableObject<Env> {
  #sql: MeteredSql
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx,env)
    this.#sql = new MeteredSql(ctx.storage.sql)
    this.#sql.exec(`
      CREATE TABLE IF NOT EXISTS spaces(scope TEXT PRIMARY KEY, roster TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS routes(k TEXT PRIMARY KEY, route TEXT NOT NULL, name TEXT NOT NULL,
        desired TEXT NOT NULL, created INTEGER NOT NULL, audited TEXT);
      CREATE TABLE IF NOT EXISTS floors(k TEXT, epoch INTEGER, committed TEXT, published TEXT, PRIMARY KEY(k,epoch)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS read_flags(scope TEXT, kind TEXT, pin TEXT, PRIMARY KEY(scope,kind));
      CREATE TABLE IF NOT EXISTS recoveries(id TEXT PRIMARY KEY, scope TEXT NOT NULL, active INTEGER NOT NULL, record TEXT NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS restoring ON recoveries(scope) WHERE active=0;
      CREATE TABLE IF NOT EXISTS retired(k TEXT, epoch INTEGER, record TEXT NOT NULL, PRIMARY KEY(k,epoch));
      CREATE TABLE IF NOT EXISTS observations(k TEXT, epoch INTEGER, seen INTEGER, colo TEXT, runtime TEXT, operations INTEGER,
        PRIMARY KEY(k,epoch,seen,colo));
      CREATE TABLE IF NOT EXISTS samples(k TEXT, epoch INTEGER, id TEXT, seen INTEGER NOT NULL,
        started INTEGER NOT NULL, ordinal INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(k,epoch,id)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS sample_time ON samples(k,epoch DESC,seen DESC,started DESC,ordinal DESC,id);
      CREATE TABLE IF NOT EXISTS egress_history(k TEXT, epoch INTEGER, id TEXT, seen INTEGER NOT NULL,
        started INTEGER NOT NULL, ordinal INTEGER NOT NULL, colo TEXT NOT NULL, PRIMARY KEY(k,epoch,id)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS egress_time ON egress_history(k,epoch DESC,seen DESC,started DESC,ordinal DESC,id);
    `)
  }
  private key(r: Pick<Route,'owner'|'tenant'|'env'|'ns'|'branch'|'variant'>) {
    return JSON.stringify([scopeKey(r),r.owner])
  }
  private lookup(key: string) {
    return this.#sql.exec<{route:string}>('SELECT route FROM routes WHERE k=?',key).toArray()[0]?.route
  }
  private gate(scope:Scope, restoreId?:string) {
    const pending = this.#sql.exec<{id:string}>(
      'SELECT id FROM recoveries WHERE scope=? AND active=0',scopeKey(scope)).toArray()[0]
    if (pending?.id !== restoreId) throw Error('restore_in_progress')
  }
  checkReadable(spaces:Scope[]) {
    for (const space of spaces) this.gate(space)
  }
  // Recheck every scope after file reads. A restore can start while a
  // default query is in flight. A prepared generation stays unobservable
  // through explicit pins until the independent activation checks succeed.
  verifyRead(pins:Pin[],historical:boolean,kind?:string) {
    for (const {scope,heads,commit} of pins) {
      if (!historical) {
        this.gate(scope)
        if (!kind) throw Error('invalid_query_kind')
        const override=this.readPins([scope],kind)[0]
        if (override) {
          if (override!==commit) throw Error('unavailable: rollback changed')
          continue
        }
        for (const h of heads) {
          const {published}=this.authority(h)
          if (!published || published.seq!==h.seq || published.digest!==h.digest)
            throw Error('unavailable: stale projection')
        }
        continue
      }
      const pending=this.#sql.exec<{record:string}>(
        'SELECT record FROM recoveries WHERE scope=? AND active=0',scopeKey(scope)).toArray()[0]
      if (!pending) continue
      const {newRoute}=JSON.parse(pending.record) as Recovery
      if (heads.some(h=>h.owner===newRoute.owner && h.gen>=newRoute.gen)) throw Error('restore_in_progress')
    }
  }
  writable(route:Route) {
    this.gate(route)
    return this.verify(route)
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
    const sql = this.#sql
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
  private authority(route:Route) {
    const key=this.key(route)
    const entry=this.#sql.exec<{route:string,audited:string|null,committed:string|null,published:string|null}>(
      'SELECT route,audited,committed,published FROM routes LEFT JOIN floors ON routes.k=floors.k AND floors.epoch=? WHERE routes.k=?',
      route.epoch,key).toArray()[0]
    if (!entry || routeKey(JSON.parse(entry.route))!==routeKey(route)) throw Error('fenced')
    // An older installation may have only the last sink audit. Never lower
    // the floor by migrating the registry or replaying an older receipt.
    const audited:Head|null=entry.audited && JSON.parse(entry.audited)
    const published=maximum(audited,entry.published && JSON.parse(entry.published))
    const committed=maximum(published,entry.committed && JSON.parse(entry.committed))
    if (committed && routeKey(committed)!==routeKey(route)) throw Error('fenced')
    return {committed,published}
  }
  verify(route:Route) { return this.authority(route).committed }
  // Record the complete published vector in one transaction before a new
  // default pin is served. Old immutable cuts remain addressable explicitly.
  recordPublished(space:Space,pin:Pin,restoreId?:string) {
    this.ctx.storage.transactionSync(()=>{
      this.gate(space,restoreId)
      for (const h of pin.heads) {
        const {published}=this.authority(h)
        if (published && maximum(published,h)===published) continue
        this.#sql.exec('INSERT INTO floors(k,epoch,published) VALUES(?,?,?) ON CONFLICT(k,epoch) DO UPDATE SET published=excluded.published',
          this.key(h),h.epoch,canonical(position(h)))
      }
    })
  }
  observe(route: Route, seen: number, colo: string, audited?: Head, receipt?:Head, base?:Head|null):Head|null {
    const floor=this.verify(route)
    if (receipt) {
      validateHead(receipt)
      if (routeKey(receipt)!==routeKey(route)) throw Error('fenced')
      if (floor && (floor.seq!==base?.seq || floor.digest!==base.digest)) return floor
      if (!floor && base) throw Error('owner_rollback')
      if (maximum(floor,receipt)!==floor) this.#sql.exec(
        'INSERT INTO floors(k,epoch,committed) VALUES(?,?,?) ON CONFLICT(k,epoch) DO UPDATE SET committed=excluded.committed',
        this.key(route),route.epoch,canonical(position(receipt)))
    }
    if (audited) {
      validateHead(audited)
      if (routeKey(audited)!==routeKey(route)) throw Error('fenced')
    }
    const key = this.key(route)
    const sql = this.#sql
    sql.exec(`INSERT INTO observations VALUES(?,?,?,?,'workerd',1)
      ON CONFLICT(k,epoch,seen,colo) DO UPDATE SET operations=operations+1`,key,route.epoch,seen,colo)
    if (audited) {
      const prior = sql.exec<{audited:string|null}>('SELECT audited FROM routes WHERE k=?',key).one().audited
      if (!prior || BigInt(JSON.parse(prior).seq)<BigInt(audited.seq)) {
        sql.exec('UPDATE routes SET audited=? WHERE k=?',canonical(audited),key)
      }
    }
    return null
  }
  /** Only the operator gateway supplies samples over a private binding.
   * No sample is an authority grant or a proof of consumer progress. */
  recordSample(route:Route, sample:Sample) {
    this.gate(route)
    this.verify(route)
    for (const h of [sample.committed,sample.delivered,sample.audited,sample.published]) {
      validateHead(h)
      if (routeKey(route)!==routeKey(h) || BigInt(h.seq)>BigInt(sample.committed.seq)) throw Error('fenced')
    }
    const key = this.key(route)
    const {epoch} = route
    const {seen,sql:{since,instance},usage:{sample:ordinal}} = sample
    if (![seen,since,ordinal].every(n=>Number.isSafeInteger(n) && n>=0) ||
        !ordinal || !instance) throw Error('invalid_telemetry')
    const id = sha256(canonical([routeKey(route),instance,ordinal]))
    const payload = canonical(sample)
    const sql = this.#sql
    this.ctx.storage.transactionSync(()=>{
      const prior = sql.exec<{payload:string}>(
        'SELECT payload FROM samples WHERE k=? AND epoch=? AND id=?',key,epoch,id).toArray()[0]
      if (prior) {
        if (prior.payload!==payload) throw Error('telemetry_conflict')
        return
      }
      sql.exec('INSERT INTO samples VALUES(?,?,?,?,?,?,?)',key,epoch,id,seen,since,ordinal,payload)
      // Retain a bounded window per physical owner, ordered by observation
      // time rather than arrival. A late retry cannot evict a newer sample.
      sql.exec(`DELETE FROM samples WHERE k=? AND epoch=? AND id IN
        (SELECT id FROM samples WHERE k=? AND epoch=?
          ORDER BY seen DESC,started DESC,ordinal DESC,id LIMIT -1 OFFSET 32)`,key,epoch,key,epoch)
      // Routine load samples and failed probes must not prune successful
      // observations. Keep their own bounded history under each epoch.
      if (sample.egress?.status==='observed') {
        const {seen,colo} = sample.egress
        if (!colo || !/^[A-Z]{3}$/.test(colo) || !Number.isSafeInteger(seen)) throw Error('invalid_telemetry')
        sql.exec('INSERT OR IGNORE INTO egress_history VALUES(?,?,?,?,?,?,?)',key,epoch,id,seen,since,ordinal,colo)
        sql.exec(`DELETE FROM egress_history WHERE k=? AND epoch=? AND id IN
          (SELECT id FROM egress_history WHERE k=? AND epoch=?
            ORDER BY seen DESC,started DESC,ordinal DESC,id LIMIT -1 OFFSET 32)`,key,epoch,key,epoch)
      }
    })
    return {id,registrySql:sql.snapshot()}
  }
  readOverrides(scope:Scope) {
    const keys=['point','where','outgoing','incoming'] as const
    return Object.fromEntries(keys.map(kind=>[kind,this.readPins([scope],kind)[0]]))
  }
  setReadPin(space: Space, kind:string, commit:string|null, expected:string|null) {
    this.gate(space)
    if (!['point','where','outgoing','incoming'].includes(kind) ||
        (commit!==null && !/^[a-f0-9]{64}$/.test(commit))) throw Error('invalid_flag')
    this.ctx.storage.transactionSync(()=>{
      const [current] = this.readPins([space],kind)
      if (current!==expected) throw Error('flag_conflict')
      this.#sql.exec('INSERT OR REPLACE INTO read_flags VALUES(?,?,?)',scopeKey(space),kind,commit)
    })
    return {kind,commit}
  }
  readPins(spaces: Scope[],kind:string) {
    return spaces.map(space=>this.#sql.exec<{pin:string|null}>(
      'SELECT pin FROM read_flags WHERE scope=? AND kind=?',scopeKey(space),kind).toArray()[0]?.pin ?? null)
  }
  recovery(id:string):Recovery|undefined {
    const row = this.#sql.exec<{record:string}>('SELECT record FROM recoveries WHERE id=?',id).toArray()[0]
    return row && JSON.parse(row.record)
  }
  private save(job:Recovery) {
    this.#sql.exec('UPDATE recoveries SET record=?, active=? WHERE id=?',
      canonical(job),Number(job.phase==='active'),job.id)
    return job
  }
  beginRecovery(space:Space, plan:Pick<Recovery,'id'|'expected'|'archive'|'replay'|'source'|'commit'>):Recovery {
    return this.ctx.storage.transactionSync(()=>{
      const existing = this.recovery(plan.id)
      if (existing) return existing
      this.gate(space)
      const sql = this.#sql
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
    if (this.recovery(id)?.phase==='prepared') this.#sql.exec('DELETE FROM recoveries WHERE id=?',id)
  }
  rotate(id:string, fenced:Head):Recovery {
    return this.ctx.storage.transactionSync(()=>{
      const job = this.recovery(id)
      if (!job || canonical(job.expected)!==canonical(fenced)) throw Error('invalid_fence')
      if (job.phase!=='prepared') return job
      this.verify(fenced)
      const k = this.key(fenced)
      const sql = this.#sql
      const old = sql.exec('SELECT name,desired,created FROM routes WHERE k=?',k).one()
      const now = Date.now()
      sql.exec('INSERT INTO retired VALUES(?,?,?)', k, fenced.epoch, canonical({...old,retiredAt:now,
        audited:fenced,archive:job.archive,restoreId:id,restoredCommit:job.commit}))
      const desired = this.env.DEFINITION.spaces.find(s=>scopeKey(s)===scopeKey(fenced))?.placement ?? 'auto'
      sql.exec('UPDATE routes SET route=?,name=?,desired=?,created=?,audited=NULL WHERE k=?',
        canonical(job.newRoute),job.newName,desired,now,k)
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
    const {audited} = this.#sql.exec<{audited:string}>('SELECT audited FROM routes WHERE k=?',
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
    const old = this.#sql.exec<{record:string}>('SELECT record FROM retired WHERE k=? AND epoch=?',
      this.key(head),head.epoch).toArray()[0]
    if (!old) throw Error('missing_restore_source')
    const {audited,archive} = JSON.parse(old.record) as {audited:Head,archive:string}
    if (routeKey(head)!==routeKey(audited)) throw Error('fenced')
    return archive
  }
  inventory(space: Space) {
    const sql = this.#sql
    const pending = sql.exec<{record:string}>('SELECT record FROM recoveries WHERE scope=? AND active=0',
      scopeKey(space)).toArray()[0]
    return space.owners.map(owner=>{
      const key = this.key({...space,owner})
      const record = sql.exec('SELECT * FROM routes WHERE k=?',key).toArray()[0]
      const requested = space.placement ?? 'auto'
      if (!record) return {owner,active:false,requested}
      const route = JSON.parse(String(record.route)) as Route
      const samples = sql.exec<{id:string,payload:string}>(`SELECT id,payload FROM samples WHERE k=?
        ORDER BY epoch DESC,seen DESC,started DESC,ordinal DESC,id LIMIT 32`,key)
        .toArray().map(({id,payload})=>({id,...JSON.parse(payload) as Sample}))
      const active = samples.filter(s=>routeKey(s.committed)===routeKey(route))
      const telemetryHistory = samples.map(({id,seen,sql,usage,ingress,egress,pending,oldestPendingMs,committed})=>({
        id,seen,epoch:committed.epoch,seq:committed.seq,instance:sql.instance,ordinal:usage.sample,
        ingress,egress,pending,oldestPendingMs,
      }))
      const egressHistory = sql.exec<{id:string,epoch:number,seen:number,colo:string}>(`
        SELECT id,epoch,seen,colo FROM egress_history WHERE k=?
        ORDER BY epoch DESC,seen DESC,started DESC,ordinal DESC,id LIMIT 32`,key)
        .toArray().map(r=>({...r,status:'observed',source:'cf.json'}))
      const latestEgress = egressHistory.find(s=>s.epoch===route.epoch) ?? null
      const observations = sql.exec('SELECT * FROM observations WHERE k=? ORDER BY seen DESC LIMIT 100',key).toArray()
      const retired = sql.exec<{record:string}>('SELECT record FROM retired WHERE k=? ORDER BY epoch',key)
        .toArray().map(r=>JSON.parse(r.record))
      const floors=this.authority(route)
      return {...record,owner,active:!pending,committedFloor:floors.committed,publishedFloor:floors.published,retired,...(pending && {restore:JSON.parse(pending.record)}),
        route,runtime:'workerd',binding:'OWNERS',requested,jurisdiction:null,serviceLocation:null,
        telemetry:active[0]??null,telemetryHistory,latestEgress,egressHistory,
        audited:record.audited ? JSON.parse(String(record.audited)):null,observations}
    })
  }
}
export function registry(env:Env) {
  return env.REGISTRY.getByName('dotdo-routes-v1')
}
export async function assertWritable(env:Env, route:Route) {
  return registry(env).writable(route)
}
export async function resolveOwner(env:Env, space:Space, owner:string, restoreId?:string) {
  const route = await registry(env).resolve(space,owner,restoreId)
  const stub = env.OWNERS.get(env.OWNERS.idFromString(route.obj),{locationHint:space.placement})
  return {route,stub}
}
