import { parquetWriteBuffer } from 'hyparquet-writer'
import { bucket, check, digest, headKey, MAX_ROWS, publishHead, utf8Size } from './shared.mjs'
import { normalizePolicy, policyFor } from './policy.mjs'
import { annotate } from './indexing/prune.mjs'

// Projection of the frozen versions wire row. Source logs own history and recovery.
export function validate(input) {
  const { ns, branch = 'main', obj, type, id, gen, seq, deleted, data, content = '', act = '', h, rels } = input
  const text = s => typeof s === 'string' && s.isWellFormed()
  const key = s => text(s) && s.length > 0 && !s.includes('\0')
  check([ns, branch, obj, type, id].every(key), 'invalid identity')
  check(Number.isInteger(gen) && gen >= 0 && gen < 2 ** 24 &&
        Number.isInteger(seq) && seq > 0 && seq < 2 ** 40, 'invalid log position')
  check([0, 1].includes(deleted) && [data, content, act].every(text) && Array.isArray(rels), 'invalid mutation')
  check((Number.isSafeInteger(h) || typeof h === 'string') && /^\d{1,20}$/.test(h) &&
        BigInt(h) < 2n ** 64n, 'send UInt64 h as a decimal string')
  const body = JSON.parse(data)
  check(body && typeof body === 'object' && !Array.isArray(body), 'expected a JSON document')
  const status = typeof body.status === 'string' ? body.status : null
  // A JSON escape can decode to an unpaired surrogate even in well-formed input.
  check(status === null || text(status), 'invalid mutation status')
  const unique = new Set()
  const edges = rels.map(({ verb, ref, deleted }) => {
    const edge = JSON.stringify([verb, ref])
    check(key(verb) && key(ref) && [0, 1].includes(deleted) && !unique.has(edge), 'invalid or repeated edge')
    unique.add(edge)
    return [verb, ref, deleted]
  })
  // h alone does not cover relationship changes, tombstones or identity.
  const row = { ns, branch, obj, type, id, gen, seq, deleted, data, content, act, h: String(h), edges }
  const count = Number.isSafeInteger(body.count) ? body.count : null
  return { ...row, status, count }
}

// The source and the ordered writer must agree before either commits a batch.
export function serializeSourceBatch(rows, { packed }) {
  check(Array.isArray(rows) && rows.length > 0 && rows.length <= 500, 'invalid source batch')
  const { ns, branch, obj, seq } = rows[0]
  check(branch && typeof obj === 'string' && !obj.includes(':'), 'invalid source owner')
  for (const [i, row] of rows.entries()) {
    validate(row)
    check(row.ns === ns && row.branch === branch && row.obj === obj && row.gen === 1 &&
      row.seq === seq + i && row.id.startsWith(obj + ':'), 'invalid source batch')
  }
  const payload = JSON.stringify(rows)
  if (packed) check(utf8Size(payload) <= 1 << 20, 'batch budget exceeded')
  return payload
}

async function prepare(input) {
  const { status, count, ...row } = validate(input)
  return { ...row, status, count, receipt: await digest(JSON.stringify(row)) }
}

const schema = `
  CREATE TABLE IF NOT EXISTS seen (
    ns TEXT, branch TEXT, obj TEXT, gen INTEGER, seq INTEGER, receipt TEXT,
    PRIMARY KEY (ns, branch, obj, gen, seq)
  );
  CREATE TABLE IF NOT EXISTS streams (
    ns TEXT, branch TEXT, obj TEXT, gen INTEGER, high INTEGER, received INTEGER,
    PRIMARY KEY (ns, branch, obj, gen)
  );
  CREATE TABLE IF NOT EXISTS docs (
    ns TEXT, branch TEXT, part INTEGER, id TEXT, type TEXT, obj TEXT, gen INTEGER, seq INTEGER,
    deleted INTEGER, status TEXT, count INTEGER, act TEXT, h TEXT, data TEXT, content TEXT,
    PRIMARY KEY (ns, branch, part, id)
  );
  CREATE TABLE IF NOT EXISTS rels (
    ns TEXT, branch TEXT, part INTEGER, id TEXT, dir TEXT, verb TEXT, ref TEXT, type TEXT,
    gen INTEGER, seq INTEGER, deleted INTEGER,
    PRIMARY KEY (ns, branch, part, id, dir, verb, ref)
  );
  CREATE TABLE IF NOT EXISTS dirty (
    ns TEXT, branch TEXT, kind TEXT, part INTEGER, PRIMARY KEY (ns, branch, kind, part)
  );
  CREATE TABLE IF NOT EXISTS settings (
    ns TEXT, branch TEXT, mode TEXT, PRIMARY KEY (ns, branch)
  );
  CREATE TABLE IF NOT EXISTS published (
    ns TEXT, branch TEXT, etag TEXT NOT NULL, PRIMARY KEY (ns, branch)
  );
`

export function encode(rows) {
  const types = { gen: 'INT32', seq: 'DOUBLE', deleted: 'INT32', count: 'DOUBLE' }
  const columnData = Object.keys(rows[0]).filter(k => !['part', 'revision', 'createdRev'].includes(k)).map(name => ({
    name, type: types[name] ?? 'STRING', nullable: name === 'status' || name === 'count', data: rows.map(row => row[name]),
  }))
  return parquetWriteBuffer({ columnData, rowGroupSize: 256, statisticsTruncateLength: 64, offsetIndex: false })
}

export async function putSegment(files, bytes, rows, prior) {
  const name = await digest(bytes) + '.parquet'
  if (prior?.name === name) return prior
  const footer = new DataView(bytes).getUint32(bytes.byteLength - 8, true) + 8
  const put = await files.put(name, bytes, { sha256: name.slice(0, 64) })
  return { name, size: put.size, etag: put.etag, rows, footer }
}

// Block intake through the conditional head write and SQLite checkpoint.
export function publishLocked(ctx, publish) {
  return ctx.blockConcurrencyWhile(async () => {
    try {
      return Response.json(await publish())
    } catch (err) {
      return Response.json({ error: err.message }, { status: 500 })
    }
  })
}

export class Projector {
  constructor(ctx, env) {
    this.ctx = ctx
    this.sql = ctx.storage.sql
    this.sql.exec(schema)
    this.files = env.FILES
    this.buckets = env.BUCKETS
    this.policy = normalizePolicy(env.POLICY)
    // Upgrade the previous local layout in place. Revision is a local change
    // cursor, independent of the generation and sequence used to choose winners.
    for (const kind of ['docs', 'rels']) {
      const columns = this.sql.exec(`SELECT * FROM ${kind} LIMIT 0`).columnNames
      for (const key of ['revision', 'createdRev']) {
        if (!columns.includes(key)) this.sql.exec(`ALTER TABLE ${kind} ADD COLUMN ${key} INTEGER NOT NULL DEFAULT 0`)
      }
      this.sql.exec(`CREATE INDEX IF NOT EXISTS ${kind}_changed ON ${kind}(ns,branch,part,revision)`)
    }
    const scopes = this.sql.exec(`SELECT DISTINCT s.ns,s.branch,mode FROM streams s
      LEFT JOIN settings USING(ns,branch)`).toArray()
    for (const { ns, branch, mode } of scopes) {
      const next = String(policyFor(this.policy, ns).reverseEdges)
      if ((mode ?? 'local') !== next) ctx.storage.transactionSync(() => this.switchMode(ns, branch, next))
    }
  }

  switchMode(ns, branch, next) {
    this.sql.exec("DELETE FROM rels WHERE ns=? AND branch=? AND dir='in'", ns, branch)
    if (next === 'local') {
      // The outgoing table retains removals as well as live rows.
      for (const r of this.sql.exec("SELECT * FROM rels WHERE ns=? AND branch=? AND dir='out'", ns, branch)) {
        this.sql.exec('INSERT INTO rels VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
          ns, branch, bucket(r.ref, this.buckets), r.ref, 'in', r.verb, r.id, r.type, r.gen, r.seq, r.deleted, r.revision, r.createdRev)
      }
    }
    this.sql.exec('INSERT OR REPLACE INTO settings VALUES (?,?,?)', ns, branch, next)
    this.sql.exec("INSERT OR IGNORE INTO dirty VALUES (?,?,'layout',0)", ns, branch)
  }

  apply(rows) {
    const sql = this.sql
    const dirty = new Set()
    let accepted = 0
    for (const m of rows) {
      const { ns, branch, obj, type, id, gen, seq, receipt } = m
      const pos = [ns, branch, obj, gen, seq]
      const [added] = sql.exec('INSERT OR IGNORE INTO seen VALUES (?,?,?,?,?,?) RETURNING rowid AS revision', ...pos, receipt)
      if (!added) {
        const prev = sql.exec('SELECT receipt FROM seen WHERE ns=? AND branch=? AND obj=? AND gen=? AND seq=?', ...pos).one()
        check(prev.receipt === receipt, 'conflicting replay')
        continue
      }
      accepted++
      const { revision } = added
      const { reverseEdges } = policyFor(this.policy, ns)
      sql.exec(`INSERT INTO streams VALUES (?,?,?,?,?,1)
                ON CONFLICT DO UPDATE SET high=max(high, excluded.high), received=received+1`, ...pos)
      const part = bucket(id, this.buckets)
      // The graph's source id has to identify one owner and type in this scope.
      const [old] = sql.exec('SELECT type,obj FROM docs WHERE ns=? AND branch=? AND part=? AND id=?', ns, branch, part, id)
      check(!old || (old.type === type && old.obj === obj), 'ambiguous id or unfenced owner change')
      const doc = sql.exec(`INSERT INTO docs VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                ON CONFLICT DO UPDATE SET gen=excluded.gen, seq=excluded.seq, deleted=excluded.deleted,
                revision=excluded.revision,
                status=excluded.status, count=excluded.count, act=excluded.act, h=excluded.h, data=excluded.data, content=excluded.content
                WHERE (excluded.gen,excluded.seq) > (gen,seq)`,
                ns, branch, part, id, type, obj, gen, seq, m.deleted, m.status, m.count, m.act, m.h, m.data, m.content, revision, revision)
      // Publish a new source watermark even when a late event changed no current row.
      dirty.add(JSON.stringify([ns, branch, doc.rowsWritten ? 'docs' : 'cursor', part]))

      // A late document may still contain the newest delta for a particular edge.
      for (const [verb, target, deleted] of m.edges) {
        const directions = [[id, 'out', target]]
        if (reverseEdges === 'local') directions.push([target, 'in', id])
        for (const [anchor, dir, ref] of directions) {
          const group = bucket(anchor, this.buckets)
          const edge = sql.exec(`INSERT INTO rels VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
                    ON CONFLICT DO UPDATE SET gen=excluded.gen, seq=excluded.seq, deleted=excluded.deleted, revision=excluded.revision
                    WHERE (excluded.gen,excluded.seq) > (gen,seq)`,
                    ns, branch, group, anchor, dir, verb, ref, type, gen, seq, deleted, revision, revision)
          if (edge.rowsWritten) dirty.add(JSON.stringify([ns, branch, 'rels', group]))
        }
      }
    }
    for (const key of dirty) {
      const [ns, branch, kind, part] = JSON.parse(key)
      sql.exec('INSERT OR IGNORE INTO settings VALUES (?,?,?)', ns, branch, String(policyFor(this.policy, ns).reverseEdges))
      sql.exec('INSERT OR IGNORE INTO dirty VALUES (?,?,?,?)', ns, branch, kind, part)
    }
    return { accepted }
  }

  // Keep a bounded pile of small edits. When it fills, fold just the changed
  // keys together. A full rewrite waits until enough distinct keys changed.
  segment(ns, branch, kind, part, prior, policy) {
    const args = [ns, branch, part]
    const scope = `FROM ${kind} WHERE ns=? AND branch=? AND part=?`
    const deltas = prior?.deltas ?? []
    const base = prior?.revision
    const last = deltas.at(-1)?.revision ?? base
    let incremental = base !== undefined && policy.maxDeltas > 0
    if (incremental) {
      // The changed index bounds this count to keys touched since the base.
      const changed = this.sql.exec(`SELECT count(*) AS n ${scope} AND revision>?`, ...args, base).one().n
      incremental = changed < prior.rows * policy.compactRatio
    }
    const fold = incremental && deltas.length >= policy.maxDeltas
    const after = incremental ? (fold ? base : last) : -1
    const order = kind === 'docs' ? 'id' : 'id,dir,verb,ref'
    const rows = []
    let chars = 0, revision = 0
    let totalRows = incremental ? (prior.totalRows ?? prior.rows) : 0
    const index = incremental ? `INDEXED BY ${kind}_changed` : ''
    const query = `SELECT * FROM ${kind} ${index} WHERE ns=? AND branch=? AND part=? AND revision>? ORDER BY ${order}`
    for (const row of this.sql.exec(query, ...args, after)) {
      if (!incremental || row.createdRev > last) totalRows++
      revision = Math.max(revision, row.revision)
      for (const value of Object.values(row)) if (typeof value === 'string') chars += value.length
      check(totalRows <= MAX_ROWS && chars <= 8 * 1024 * 1024, 'segment too large, increase buckets and replay')
      rows.push(row)
    }
    if (!rows.length || revision === last) return
    return { rows, revision, totalRows, incremental, fold }
  }

  async publish(ns, branch, failBeforeHead) {
    const streams = this.sql.exec('SELECT obj,gen,high,received FROM streams WHERE ns=? AND branch=? ORDER BY obj,gen', ns, branch).toArray()
    // This experiment starts each source generation at 1. A missing suffix needs an external audit.
    const gaps = streams.filter(s => s.received !== s.high)
    if (gaps.length) return { ns, branch, gaps }
    const key = await headKey(ns, branch)
    const old = await this.files.get(key)
    const writer = this.ctx.id.toString()
    const head = old ? await old.json() : { ns, branch, writer, buckets: this.buckets, docs: {}, rels: {} }
    check(head.writer === writer && head.ns === ns && head.branch === branch && head.buckets === this.buckets,
      'wrong publisher or layout')
    const watermarks = new Map(streams.map(s => [JSON.stringify([s.obj, s.gen]), s.high]))
    for (const { obj, gen, high } of head.streams ?? []) {
      check(watermarks.get(JSON.stringify([obj, gen])) >= high, 'source behind published head, replay before publishing')
    }
    head.streams = streams
    const policy = policyFor(this.policy, ns)
    head.reverseEdges = policy.reverseEdges
    let written = 0, bytes = 0
    // Dirty partitions and SQLite revision numbers are valid only for the head
    // we checkpointed. A missing or restored head needs a complete snapshot.
    const [published] = this.sql.exec('SELECT etag FROM published WHERE ns=? AND branch=?', ns, branch)
    const rebuild = !old || old.etag !== published?.etag
    const dirty = rebuild ? [] : this.sql.exec('SELECT kind,part FROM dirty WHERE ns=? AND branch=? ORDER BY kind,part', ns, branch).toArray()
    const parts = []
    for (const kind of ['docs', 'rels']) {
      if (rebuild || (kind === 'rels' && dirty.some(p => p.kind === 'layout'))) {
        head[kind] = {}
        parts.push(...this.sql.exec(`SELECT DISTINCT '${kind}' AS kind,part FROM ${kind} WHERE ns=? AND branch=?`, ns, branch))
      } else parts.push(...dirty.filter(p => p.kind === kind))
    }
    for (const { kind, part } of parts) {
      const prev = head[kind][part]
      const segment = this.segment(ns, branch, kind, part, prev, policy)
      if (!segment) continue
      const put = await putSegment(this.files, encode(segment.rows), segment.rows.length, prev)
      const file = { ...put, revision: segment.revision }
      if (segment.incremental) {
        const deltas = segment.fold ? [] : (prev.deltas ?? [])
        const delta = kind === 'rels' && policy.reverseEdges === 'global' ? await annotate(file, segment.rows) : file
        head[kind][part] = { ...prev, totalRows: segment.totalRows, deltas: [...deltas, delta] }
      } else {
        delete file.deltas
        delete file.totalRows
        head[kind][part] = file
      }
      if (put !== prev) {
        written++
        bytes += put.size
      }
    }
    check(!failBeforeHead, 'injected failure before commit')
    // One conditional publication covers docs, both edge directions and the applied source vector.
    const stored = await publishHead(this.files, key, old, head, 'head changed during publish')
    this.ctx.storage.transactionSync(() => {
      this.sql.exec('INSERT OR REPLACE INTO published VALUES (?,?,?)', ns, branch, stored.etag)
      this.sql.exec('DELETE FROM dirty WHERE ns=? AND branch=?', ns, branch)
    })
    return { ns, branch, written, bytes, headBytes: stored.size }
  }

  async fetch(request) {
    const { pathname } = new URL(request.url)
    if (pathname === '/ingest') {
      const batch = await request.json()
      check(Array.isArray(batch) && batch.length <= 500, 'batch too large')
      const prepared = await Promise.all(batch.map(prepare))
      return Response.json(this.ctx.storage.transactionSync(() => this.apply(prepared)))
    }
    if (pathname === '/pending') {
      return Response.json(this.sql.exec('SELECT DISTINCT ns,branch FROM dirty').toArray())
    }
    if (pathname === '/size') return Response.json(this.sql.databaseSize)
    check(pathname === '/publish', 'unexpected route')
    const { ns, branch, failBeforeHead } = await request.json()
    return publishLocked(this.ctx, () => this.publish(ns, branch, failBeforeHead))
  }
}
