// A single-use test in a private, disposable SQLite namespace. Only the
// controller runs alarms. Inspecting the report never opens a subject.
import { DurableObject } from 'cloudflare:workers'
import { check, digest } from '../shared.mjs'

const hour = 3600000, day = 24 * hour
const delays = { hour, day, week: 7 * day }
const sides = ['west', 'east']
const opposite = side => side === 'west' ? 'east' : 'west'
const tag = async s => (await digest(s)).slice(0, 24)

function subjects(group, side) {
  const prefix = group + '-' + side + '-'
  return ['wipe0','wipe1','wipe2','keep','empty'].map(k => prefix + k)
}

export class Probe extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env)
    this.db = ctx.storage
    this.boot = crypto.randomUUID()
  }

  async location() {
    const r = await fetch('https://workers.cloudflare.com/cf.json',
      { redirect: 'manual', signal: AbortSignal.timeout(5000), cache: 'no-store' })
    check(r.ok, 'probe')
    const { colo } = await r.json()
    check(/^[A-Z]{3}$/.test(colo), 'colo')
    return colo
  }

  // Subject RPCs. Duplicate delivery of an observation must not overwrite
  // first contact. Nothing is persisted on the never-written controls at seed.
  async record(label, kind) {
    const prior = await this.db.get('result-' + label)
    if (prior) return prior
    const at = Date.now()
    const before = await this.db.get('marker') ?? null
    const row = { id: await tag(this.ctx.id.toString()), boot: await tag(this.boot),
      at, before, colo: await this.location() }
    if (kind !== 'empty') {
      row.after = before ?? label
      await this.db.put({ marker:row.after, ['result-' + label]:row })
    }
    return row
  }
  async wipe() {
    const before = await this.db.get('marker')
    await this.db.deleteAlarm()
    await this.db.deleteAll()
    return { at:Date.now(), before:before ?? null }
  }
  async confirm() {
    return { colo:await this.location(), marker:await this.db.get('marker') ?? null }
  }
  async echo() { return true }

  // A verified anchor performs the first unhinted access to every candidate.
  async batch(action, label, keys, expected) {
    const anchor = await this.location()
    if (expected) check(expected === anchor, 'anchor_changed')
    if (!await this.db.get('anchor')) await this.db.put('anchor',anchor)
    const data = {}
    for (let i=0; i<keys.length; i+=5) {
      await Promise.all(keys.slice(i,i+5).map(async name => {
        const pool = this.env.PROBES
        const id = pool.idFromName(name)
        const subject = pool.get(id)
        if (action === 'wipe') {
          data[name] = await subject.wipe()
          return
        }
        const empty = label === 'initial' && name.endsWith('-empty')
        const row = await subject.record(label, empty ? 'empty' : 'persist')
        check(row.id === await tag(id.toString()), 'wrong_id')
        const t = Date.now()
        await subject.echo()
        const pingMs = Date.now()-t
        const confirmed = await subject.confirm()
        data[name] = { ...row, pingMs, confirmed:confirmed.colo, marker:confirmed.marker }
      }))
    }
    return {anchor,data}
  }

  // Controller RPCs. The west and east labels mean two anchor requests.
  // Both anchors and all subjects share the same provider namespace.
  anchor(side) {
    const pool = this.env.PROBES
    return pool.get(pool.idFromName('anchor-'+side), {locationHint:side==='west'?'enam':'weur'})
  }
  async report() {
    return { state:await this.db.get('state') ?? null, alarm:await this.db.getAlarm() }
  }
  async schedule(s) {
    const now = Date.now()
    if (s.next) await this.db.setAlarm(Math.max(now+100, Math.min(s.due,now+7*day)))
    else await this.db.deleteAlarm()
    await this.db.put('state',s)
  }
  async start() {
    if (this.starting || await this.db.get('state')) return this.report()
    if (this.starting) return this.report()
    this.starting = true
    const s = {version:1,started:Date.now(),anchors:{},seed:{},clears:{},rounds:{},phase:'seeding'}
    await this.db.put('state',s)
    const groups = ['hour','day','week','untouched']
    await Promise.all(sides.map(async side => {
      const seed = await this.anchor(side).batch('record','initial',groups.flatMap(g=>subjects(g,side)))
      s.anchors[side] = seed.anchor
      Object.assign(s.seed,seed.data)
    }))
    check(s.anchors.west !== s.anchors.east,'same_anchor')
    for (const row of Object.values(s.seed)) check(row.before===null && row.colo===row.confirmed,'seed')
    for (const g of groups) for (const side of sides) {
      const local = subjects(g,side).slice(0,3).filter(k=>s.seed[k].colo===s.anchors[side])
      check(local.length>0,'no_anchor_control')
    }
    await this.clear(s,groups,'initial')
    s.zero = Date.now()
    s.next = 'hour'
    s.due = s.zero + hour
    s.phase = 'waiting'
    await this.schedule(s)
    return this.report()
  }
  async clear(s, groups, label) {
    const cleared = {}
    await Promise.all(sides.map(async side => {
      const names = groups.flatMap(g=>subjects(g,side).slice(0,3))
      const result = await this.anchor(side).batch('wipe',label,names,s.anchors[side])
      Object.assign(cleared,result.data)
    }))
    for (const r of Object.values(cleared)) {
      check(r.before===label || (label==='week' && r.before===null && s.failures>0),'wrong_marker')
    }
    s.clears[label]=cleared
  }
  async readGroup(s,label,group) {
    const rows={}
    await Promise.all(sides.map(async side => {
      const other = opposite(side)
      const names = subjects(group,side).slice(0, label==='afterWeek'?4:5)
      names.push(label+'-'+side+'-new0',label+'-'+side+'-new1')
      const {anchor,data} = await this.anchor(other).batch('record',label,names,s.anchors[other])
      for (const [name,row] of Object.entries(data)) {
        const before = label==='afterWeek' ? s.rounds.week.rows[name] : s.seed[name]
        const cleared = label==='afterWeek'?s.clears.week[name]:s.clears.initial[name]
        const kept = name.endsWith('-keep')
        const expected = kept ? 'initial' : null
        const valid = row.colo===row.confirmed && row.before===expected &&
          row.marker===(expected??label) && (!before || (row.id===before.id && row.boot!==before.boot))
        const changed = Boolean(valid && cleared && before && before.colo!==anchor && row.colo===anchor)
        rows[name]={...row,anchor,valid,changed,from:before?.colo??null,elapsedMs:cleared?row.at-cleared.at:null}
      }
    }))
    return {at:Date.now(),rows}
  }
  async alarm() {
    const s=await this.db.get('state')
    if (!s?.next) return
    if (Date.now()<s.due) return this.schedule(s)
    // Set a recovery wakeup before doing any external work.
    await this.db.setAlarm(Date.now()+60_000)
    const stage=s.next
    try {
      if (stage==='clearAgain') {
        await this.clear(s,['week'],'week')
        s.recleared=Date.now()
        s.next='afterWeek'
        s.due=s.recleared+35*day
      } else {
        const group=stage==='afterWeek'?'week':stage
        s.rounds[stage]=await this.readGroup(s,stage,group)
        if (stage==='hour'||stage==='day') {
          s.next=stage==='hour'?'day':'week'
          s.due=s.zero+delays[s.next]
        } else if (stage==='week') {
          const rows=Object.values(s.rounds.week.rows)
          const moved=rows.some(r=>r.changed)
          const valid=rows.filter(r=>r.valid&&r.elapsedMs!==null&&r.from!==r.anchor).length
          check(valid>0,'no_valid_week')
          s.extend=!moved
          s.next=moved?null:'clearAgain'
          s.due=moved?null:Date.now()+1000
        } else if (stage==='afterWeek') {
          s.next='untouched'
          s.due=Date.now()+1000
        } else {s.next=null;s.due=null}
      }
      s.failures=0
      s.phase=s.next?'waiting':'complete'
    } catch {
      s.failures=(s.failures??0)+1
      if(s.failures>=4) {
        s.phase='failed'
        s.failedAt=stage
        s.next=null
        s.due=null
      } else s.due=Date.now()+60_000
    }
    await this.schedule(s)
  }
}

export default {
  async fetch(req,env) {
    if (req.method!=='POST' || Date.now()>=env.EXPIRES ||
        await digest(req.headers.get('authorization')||'')!==env.AUTH_HASH) return new Response(null,{status:403})
    const path=new URL(req.url).pathname
    if(path==='/ready')return Response.json({ready:true})
    const ctl=env.PROBES.get(env.PROBES.idFromName('test-control'))
    if(path==='/status')return Response.json(await ctl.report())
    if(path==='/start'&&Date.now()<env.START_BY)return Response.json(await ctl.start())
    return new Response(null,{status:404})
  }
}
