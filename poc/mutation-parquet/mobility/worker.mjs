// One logical key in this fixture, three physical incarnations. Both providers
// execute this same code. The registry lives outside every migrating owner.
import { DurableObject } from 'cloudflare:workers'
import { digest } from '../shared.mjs'
import { activity } from './telemetry.mjs'
import { logical, scope } from './scope.mjs'

const json = JSON.stringify
const same = (a,b) => json(a)===json(b)
function requireThat(ok,code) { if(!ok) throw Error('fixture:'+code) }
const text = new TextEncoder()
const sqliteText = value => typeof value==='string' && value.isWellFormed() && !value.includes('\0')
const message = (kind,payload) => text.encode(json([logical,kind,payload]))

async function sign(key,kind,payload) {
  const bytes = await crypto.subtle.sign('HMAC',await key,message(kind,payload))
  return {kind,payload,mac:btoa(String.fromCharCode(...new Uint8Array(bytes)))}
}
async function verify(key,kind,record) {
  requireThat(record?.kind===kind && typeof record.mac==='string' && /^[A-Za-z0-9+/]{43}=$/.test(record.mac),'invalid-proof')
  const bytes = Uint8Array.from(atob(record.mac),c=>c.charCodeAt(0))
  requireThat(await crypto.subtle.verify('HMAC',await key,bytes,message(kind,record.payload)),'invalid-proof')
  return record.payload
}
async function observed(env) {
  if(!env.LIVE) return null
  const endpoint=env.COLO_URL??'https://workers.cloudflare.com/cf.json'
  const res=await fetch(endpoint,{redirect:'manual',signal:AbortSignal.timeout(7000)})
  requireThat(res.ok,'location-unavailable')
  const {colo}=await res.json()
  requireThat(typeof colo==='string' && /^[A-Z]{3}$/.test(colo),'location-unavailable')
  return colo
}

export class Probe extends DurableObject {
  constructor(ctx,env) {
    super(ctx,env)
    this.sql=ctx.storage.sql
    this.exec=(...args)=>this.sql.exec(...args).toArray()
    this.tx=callback=>ctx.storage.transactionSync(callback)
    this.key=crypto.subtle.importKey('raw',text.encode(env.KEY),{name:'HMAC',hash:'SHA-256'},false,['sign','verify'])
    // Only previously identified managed owners report on construction.
    // Avoid recursion on the directory and avoid probing unused candidates.
    if(env.LIVE && this.exec("SELECT 1 FROM sqlite_master WHERE name='placement'").length){
      const row=this.exec('SELECT meta FROM placement')[0]
      if(row)ctx.waitUntil(this.reportWake(JSON.parse(row.meta)).catch(()=>{}))
    }
  }

  async reportWake(meta){
    const proof=await this.identity(meta,'wake')
    const ns=this.env.PROBES
    await ns.get(ns.idFromName('catalog')).directory({action:'observe',proof})
  }

  // An egress observation is evidence of proximity, never a residency assertion.
  async locate() { return observed(this.env) }
  async planPlacement() {
    const anchor=await this.locate(), candidates=[]
    for(let i=0;i<4;i++) {
      const name='return-'+i
      const target=this.env.PROBES.get(this.env.PROBES.idFromName(name)) // first touch here, no child hint
      const colo=await target.locate()
      candidates.push(colo)
      if(colo===anchor)return {name,anchor,candidates,colo}
    }
    return {anchor,candidates}
  }

  // One immutable identity row per physical owner plus a single active pointer.
  async directory(cmd) {
    if(!this.directoryInitialized)this.sql.exec(`CREATE TABLE IF NOT EXISTS homes (
      logical TEXT, epoch INTEGER, physical TEXT, name TEXT, provider TEXT,
      requested TEXT, observed TEXT, observedAt INTEGER, evidence TEXT, anchor TEXT,
      namespaceKey TEXT, schemaVersion INTEGER, status TEXT, verifiedSeq INTEGER, checksum TEXT,
      registeredAt INTEGER, activatedAt INTEGER, endedAt INTEGER,
      PRIMARY KEY(logical,epoch), UNIQUE(namespaceKey,physical));
      CREATE TABLE IF NOT EXISTS routes(logical TEXT PRIMARY KEY, epoch INTEGER);
      CREATE TABLE IF NOT EXISTS observations (
      logical TEXT, epoch INTEGER, physical TEXT, observed TEXT, measured INTEGER,
      evidence TEXT, PRIMARY KEY(logical,epoch,measured));
      CREATE INDEX IF NOT EXISTS location ON homes(provider,observed,status);`)
    this.directoryInitialized=true
    const home=epoch=>this.exec('SELECT * FROM homes WHERE logical=? AND epoch=?',logical,epoch)[0]
    const current=()=>this.exec('SELECT h.* FROM homes h JOIN routes r USING(logical,epoch) WHERE logical=?',logical)[0]
    if(cmd.action==='inventory')return {scope,entries:this.exec('SELECT * FROM homes WHERE logical=? ORDER BY epoch',logical),route:current()??null,
      observations:this.exec('SELECT * FROM observations WHERE logical=? ORDER BY measured,epoch',logical)}
    if(cmd.action==='observe'){
      const m=await verify(this.key,'identity',cmd.proof)
      return this.tx(()=>{
        const row=home(m.epoch)
        requireThat(row && row.physical===m.physical && row.namespaceKey===m.namespaceKey,'unknown-placement')
        const args=[logical,m.epoch,m.physical,m.observed,m.observedAt,m.evidence]
        this.sql.exec('INSERT OR IGNORE INTO observations VALUES (?,?,?,?,?,?)',...args)
        this.sql.exec('UPDATE homes SET observed=?,observedAt=?,evidence=? WHERE logical=? AND epoch=? AND observedAt<?',
          m.observed,m.observedAt,m.evidence,logical,m.epoch,m.observedAt)
        return {recorded:true}
      })
    }
    if(cmd.action==='register') {
      const m=await verify(this.key,'identity',cmd.proof)
      const {epoch,physical,name,provider,requested,observed,observedAt,evidence,anchor,namespaceKey}=m
      return this.tx(()=>{
        const previous=home(epoch)
        if(previous) {
          requireThat(previous.physical===physical && previous.namespaceKey===namespaceKey,'placement-exists')
          return previous
        }
        requireThat(epoch===(current()?.epoch??0)+1,'stale-epoch')
        this.sql.exec('INSERT INTO homes VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          logical,epoch,physical,name,provider,requested,observed,observedAt,evidence,anchor,
          namespaceKey,scope.schema,'staging',null,null,Date.now(),null,null)
        this.sql.exec('INSERT INTO observations VALUES (?,?,?,?,?,?)',logical,epoch,physical,observed,observedAt,evidence)
        return home(epoch)
      })
    }
    if(cmd.action==='authorize'){
      const ack=await verify(this.key,'loaded',cmd.loaded)
      const src=current()
      const next=home(ack.epoch)
      requireThat(src && src.epoch+1===ack.epoch && src.physical===ack.from &&
        next?.status==='staging' && next.physical===ack.physical,'wrong-placement')
      return sign(this.key,'transfer',ack)
    }
    requireThat(cmd.action==='switch','unknown-directory-operation')
    const ready=await verify(this.key,'ready',cmd.ready)
    const seal=ready.epoch===1 ? null : await verify(this.key,'frozen',cmd.seal)
    const grant=this.tx(()=>{
      const destination=home(ready.epoch)
      const src=current()
      requireThat(destination && destination.physical===ready.physical,'unknown-destination')
      const {epoch,high,hash}=ready
      if(src?.epoch===epoch) {
        requireThat(src.verifiedSeq===high && src.checksum===hash,'conflicting-grant')
        return ready
      }
      requireThat(epoch===(src?.epoch??0)+1 && destination.status==='staging','stale-epoch')
      if(src) {
        requireThat(seal.physical===src.physical && seal.epoch===src.epoch &&
          seal.next===destination.physical && seal.high===high && seal.hash===hash,'wrong-cut')
        this.sql.exec("UPDATE homes SET status='fenced',verifiedSeq=?,checksum=?,endedAt=? WHERE logical=? AND epoch=?",
          high,hash,Date.now(),logical,src.epoch)
      } else requireThat(epoch===1 && high===0,'nonempty-bootstrap')
      this.sql.exec("UPDATE homes SET status='current',verifiedSeq=?,checksum=?,activatedAt=? WHERE logical=? AND epoch=?",
        high,hash,Date.now(),logical,epoch)
      this.sql.exec('INSERT INTO routes VALUES(?,?) ON CONFLICT(logical) DO UPDATE SET epoch=excluded.epoch',logical,epoch)
      return ready
    })
    return sign(this.key,'grant',grant)
  }

  // Materialized data, application receipts, and an ordered log of local writes.
  tables() {
    this.sql.exec(`CREATE TABLE IF NOT EXISTS owner (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), epoch INTEGER, mode TEXT, high INTEGER, target TEXT, baseHash TEXT);
      CREATE TABLE IF NOT EXISTS docs (id TEXT PRIMARY KEY, body TEXT, seq INTEGER);
      CREATE TABLE IF NOT EXISTS edges (id TEXT, verb TEXT, ref TEXT, PRIMARY KEY(id,verb,ref));
      CREATE TABLE IF NOT EXISTS receipts (op TEXT PRIMARY KEY, seq INTEGER UNIQUE, hash TEXT);
      CREATE TABLE IF NOT EXISTS tail (seq INTEGER PRIMARY KEY, payload TEXT);`)
    this.ownerInitialized=true
  }
  info() { return this.exec('SELECT * FROM owner')[0] }
  image() {
    return {scope,high:this.info().high,
      docs:this.exec('SELECT id,body,seq FROM docs ORDER BY id'),
      edges:this.exec('SELECT id,verb,ref FROM edges ORDER BY id,verb,ref'),
      receipts:this.exec('SELECT op,seq,hash FROM receipts ORDER BY seq')}
  }
  async prepare(rows) {
    requireThat(Array.isArray(rows) && rows.length<=256,'batch-size')
    return Promise.all(rows.map(async row=>{
      const {op,id,body,refs}=row??{}
      requireThat(sqliteText(op) && op && sqliteText(id) && id && Array.isArray(refs) && refs.length<=8 &&
        (body===null ? refs.length===0 : sqliteText(body)) &&
        refs.every(sqliteText) && new Set(refs).size===refs.length,'invalid-change')
      return {row,hash:await digest(json([op,id,body,refs]))}
    }))
  }
  apply(batch,high,local) {
    let duplicates=0
    for(const {row,hash} of batch) {
      const {op,id,body,refs}=row
      const old=this.exec('SELECT * FROM receipts WHERE op=?',op)[0]
      if(old) {
        requireThat(old.hash===hash && (local || row.seq===old.seq),'divergent-retry')
        duplicates++
        continue
      }
      high++
      requireThat(local || row.seq===high,'gap')
      this.sql.exec('INSERT INTO receipts VALUES (?,?,?)',op,high,hash)
      this.sql.exec('DELETE FROM edges WHERE id=?',id)
      if(body===null)this.sql.exec('DELETE FROM docs WHERE id=?',id)
      else {
        this.sql.exec('INSERT OR REPLACE INTO docs VALUES(?,?,?)',id,body,high)
        for(const ref of refs)this.sql.exec('INSERT INTO edges VALUES(?,?,?)',id,'type',ref)
      }
      if(local)this.sql.exec('INSERT INTO tail VALUES(?,?)',high,json({op,id,body,refs,seq:high}))
    }
    if(duplicates<batch.length)this.sql.exec('UPDATE owner SET high=?',high)
    return {high,duplicates}
  }

  async identity(meta,reason='demand') {
    if(this.env.TELEMETRY && this.env.TELEMETRY_KEY)
      this.activity??=activity({binding:this.env.TELEMETRY,key:this.env.TELEMETRY_KEY,
        scope:logical,physical:this.ctx.id.toString(),epoch:meta.epoch})
    if(this.env.LIVE && reason==='demand'){
      this.sql.exec('CREATE TABLE IF NOT EXISTS placement (id INTEGER PRIMARY KEY, meta TEXT)')
      this.sql.exec('INSERT OR IGNORE INTO placement VALUES (1,?)',json(meta))
      requireThat(this.exec('SELECT meta FROM placement')[0].meta===json(meta),'identity-conflict')
    }
    const observedAt=Date.now()
    let colo
    try{colo=await this.locate()}
    finally{if(this.activity)this.ctx.waitUntil(this.activity.flush(reason,colo??null))}
    const source=this.env.COLO_URL?'snippet':'cf.json'
    return sign(this.key,'identity',{...meta,physical:this.ctx.id.toString(),
      observed:colo,observedAt,evidence:colo?source+'/'+reason:meta.provider==='self'?'local-disk':'offline'})
  }
  async handle(cmd) {
    let failed=true
    try{
      const result=await this.execute(cmd)
      failed=false
      return result
    }finally{
      if(this.activity?.record({write:cmd.action==='write',failed}))
        this.ctx.waitUntil(this.activity.flush('activity'))
    }
  }
  async execute(cmd) {
    const {action,epoch}=cmd
    const physical=this.ctx.id.toString()
    const key=this.key
    const guard=mode=>{
      const s=this.info()
      requireThat(s && s.epoch===epoch && s.mode===mode,'inactive-or-stale')
      return s
    }
    if(!this.ownerInitialized)this.tables()
    if(action==='bootstrap'){
      requireThat(epoch===1,'wrong-epoch')
      this.tx(()=>this.sql.exec("INSERT OR IGNORE INTO owner VALUES(1,1,'ready',0,NULL,NULL)"))
      guard('ready')
      return sign(key,'ready',{physical,epoch,high:0,hash:await digest(json(this.image()))})
    }
    if(action==='activate'){
      const grant=await verify(key,'grant',cmd.proof)
      requireThat(grant.epoch===epoch && grant.physical===physical,'wrong-owner')
      if(this.info()?.mode==='current')return {high:guard('current').high}
      guard('ready')
      requireThat(await digest(json(this.image()))===grant.hash,'bad-image')
      return this.tx(()=>{
        const {high}=guard('ready')
        requireThat(high===grant.high,'wrong-high')
        this.sql.exec("UPDATE owner SET mode='current'")
        return {high}
      })
    }
    if(action==='write'){
      const batch=await this.prepare(cmd.rows)
      return this.tx(()=>this.apply(batch,guard('current').high,true))
    }
    if(action==='read'||action==='checkpoint'){
      const {high}=guard('current')
      const image=this.image()
      const hash=await digest(json(image))
      return {image,hash,proof:await sign(key,'base',{epoch,physical,high,hash})}
    }
    if(action==='stage'){
      const b=await verify(key,'base',cmd.proof)
      const {image}=cmd
      requireThat(b.epoch+1===epoch && same(image.scope,scope) && image.high===b.high &&
        b.hash===await digest(json(image)),'bad-image')
      this.tx(()=>{
        const current=this.info()
        if(current) {
          requireThat(current.mode==='staging' && current.target===b.physical && current.epoch===epoch,'already-loaded')
          if(current.baseHash===b.hash)return
          requireThat(b.high>current.high,'older-image')
          this.sql.exec('DELETE FROM owner; DELETE FROM docs; DELETE FROM edges; DELETE FROM receipts;')
        }
        this.sql.exec("INSERT INTO owner VALUES(1,?,'staging',?,?,?)",epoch,b.high,b.physical,b.hash)
        for(const {id,body,seq} of image.docs)this.sql.exec('INSERT INTO docs VALUES(?,?,?)',id,body,seq)
        for(const {id,verb,ref} of image.edges)this.sql.exec('INSERT INTO edges VALUES(?,?,?)',id,verb,ref)
        for(const {op,seq,hash} of image.receipts)this.sql.exec('INSERT INTO receipts VALUES(?,?,?)',op,seq,hash)
        requireThat(same(image,this.image()),'stage-mismatch')
      })
      return sign(key,'loaded',{epoch,physical,from:b.physical,base:b.hash})
    }
    if(action==='freeze'){
      const base=await verify(key,'base',cmd.proof)
      const dest=await verify(key,'transfer',cmd.destination)
      requireThat(base.physical===physical && base.epoch===epoch && dest.epoch===epoch+1 &&
        dest.from===physical && dest.base===base.hash,'wrong-destination')
      const cut=this.tx(()=>{
        const s=this.info()
        requireThat(s && s.epoch===epoch && base.high<=s.high &&
          (s.mode==='current'||(s.mode==='frozen'&&s.target===dest.physical)),'inactive-or-stale')
        const tail=this.exec('SELECT payload FROM tail WHERE seq>? ORDER BY seq LIMIT 257',base.high)
        requireThat(tail.length<=256 && tail.length===s.high-base.high,'refresh-checkpoint')
        this.sql.exec("UPDATE owner SET mode='frozen',target=?",dest.physical)
        return {image:this.image(),tail:tail.map(r=>JSON.parse(r.payload))}
      })
      const {image,tail}=cut
      const seal=await sign(key,'frozen',{physical,epoch,next:dest.physical,high:image.high,
        hash:await digest(json(image)),base:base.hash,tail:await digest(json(tail))})
      return {seal,tail}
    }
    if(action==='catchup'){
      const cut=await verify(key,'frozen',cmd.seal)
      requireThat(epoch===cut.epoch+1 && cut.next===physical &&
        cut.tail===await digest(json(cmd.tail)),'wrong-tail')
      const batch=await this.prepare(cmd.tail)
      const image=this.tx(()=>{
        const s=this.info()
        requireThat(s && ['staging','ready'].includes(s.mode) && s.epoch===epoch &&
          s.baseHash===cut.base && s.target===cut.physical,'wrong-checkpoint')
        requireThat(this.apply(batch,s.high,false).high===cut.high,'gap')
        return this.image()
      })
      const hash=await digest(json(image))
      requireThat(hash===cut.hash,'digest-mismatch')
      this.sql.exec("UPDATE owner SET mode='ready' WHERE mode='staging'")
      guard('ready')
      return sign(key,'ready',{physical,epoch,high:image.high,hash})
    }
    throw Error('fixture:unknown-action')
  }
}

export default {async fetch(req,env){
  if(new URL(req.url).pathname!=='/apply'||req.method!=='POST')return new Response(null,{status:404})
  const cmd=await req.json()
  const local=env.ROLE==='self'
  const binding=env.PROBES
  try {
    requireThat(cmd.scope===logical,'wrong-scope')
    const {epoch,action}=cmd
    if(!local && action==='plan') {
      const anchor=binding.get(binding.idFromName('anchor'),{locationHint:'weur'})
      const selection=await anchor.planPlacement()
      return Response.json({selection,ingress:req.cf?.colo??null})
    }
    if(!local && ['register','authorize','switch','inventory','observe'].includes(action)) {
      return Response.json(await binding.get(binding.idFromName('catalog')).directory(cmd))
    }
    requireThat(local?epoch===2:epoch===1||epoch===3,'wrong-placement')
    const name=local?'self':epoch===1?'origin':cmd.name
    requireThat(typeof name==='string' && /^(origin|self|return-[0-3])$/.test(name) &&
      (epoch!==3||name.startsWith('return-')),'bad-name')
    const target=binding.get(binding.idFromName(name))
    if(action==='identify'){
      const proof=await target.identity({epoch,name,provider:local?'self':'managed',
        namespaceKey:local?'lab-workerd':cmd.namespaceKey,
        requested:epoch===3?'weur (anchor hint)':local?'local':'default',
        anchor:epoch===3?cmd.anchor:null})
      return Response.json(proof)
    }
    return Response.json(await target.handle(cmd))
  } catch(err) {
    const code=/fixture:([a-z-]+)/.exec(err.message)?.[1]
    if(!code)return Response.json({rejected:'runtime-'+String(err.message).replace(/[A-Za-z0-9_-]{16,}/g,'…').slice(0,140)})
    return Response.json({rejected:code})
  }
}}
