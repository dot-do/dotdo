import { check, headKey, publishHead } from './shared.mjs'
import { encode, putSegment, serializeSourceBatch, validate } from './projector.mjs'
import { ranges, select } from './reader.mjs'
import { annotate } from './indexing/prune.mjs'

// Alternative for strictly ordered outboxes. One namespace and branch, fixed
// ownership, gen 1, owner:local-id, stable types checked by Source, exact batch
// boundaries on retry. No per-document SQLite state or per-event receipt.
export class Packed {
  constructor(ctx, env) {
    this.ctx = ctx
    this.files = env.FILES
    this.sql = ctx.storage.sql
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS inbox(
        row INTEGER PRIMARY KEY, obj TEXT, first INTEGER, last INTEGER, payload TEXT, UNIQUE(obj,first)
      );
      CREATE TABLE IF NOT EXISTS checkpoint(id INTEGER PRIMARY KEY, ns TEXT, branch TEXT, published INTEGER);
    `)
  }

  append(rows) {
    const payload = serializeSourceBatch(rows, { packed: true })
    const { ns, branch, obj, seq } = rows[0]
    const [state] = this.sql.exec('SELECT ns,branch FROM checkpoint')
    check(!state || (state.ns === ns && state.branch === branch), 'one scope per packed writer')
    const [old] = this.sql.exec('SELECT payload FROM inbox WHERE obj=? AND first=?', obj, seq)
    if (old) {
      check(payload === old.payload, 'conflicting replay')
      return { accepted: 0, sqlWrites: 0 }
    }
    const [prev] = this.sql.exec('SELECT last FROM inbox WHERE obj=? ORDER BY first DESC LIMIT 1', obj)
    check(seq === (prev?.last ?? 0) + 1, 'gap or overlapping batch')
    let sqlWrites = 0
    if (!state) sqlWrites += this.sql.exec('INSERT INTO checkpoint VALUES(1,?,?,0)', ns, branch).rowsWritten
    sqlWrites += this.sql.exec('INSERT INTO inbox(obj,first,last,payload) VALUES(?,?,?,?)',
      obj, seq, rows.at(-1).seq, payload).rowsWritten
    return { accepted: rows.length, sqlWrites }
  }

  async publish({ ns, branch, failBeforeHead, parallelPuts = false, includeReceipt = false }) {
    const state = this.sql.exec('SELECT * FROM checkpoint').one()
    check(ns === state.ns && branch === state.branch, 'wrong packed scope')
    const key = await headKey(ns, branch)
    const writer = this.ctx.id.toString()
    const old = await this.files.get(key)
    const head = old ? await old.json() : {
      ns, branch, writer, buckets: 1, docs: {}, rels: {}, streams: [], packedThrough: 0, reverseEdges: 'global',
    }
    check(head.writer === writer && head.ns === ns && head.branch === branch &&
      head.packedThrough >= state.published, 'wrong or missing packed head')
    const streams = new Map(head.streams.map(s => [s.obj, s.high]))
    // A lost checkpoint can follow a successful R2 commit. Row numbers alone
    // cannot identify its prefix if the inbox was rebuilt from source batches.
    if (head.packedThrough > state.published) {
      const prefix = this.sql.exec('SELECT obj,max(last) AS high,count(*) AS batches FROM inbox WHERE row<=? GROUP BY obj',
        head.packedThrough).toArray()
      check(prefix.length === streams.size && prefix.every(({ obj, high }) => streams.get(obj) === high) &&
        prefix.reduce((n, p) => n + p.batches, 0) === head.packedThrough, 'packed inbox does not match published prefix')
    }
    const docs = new Map(), rels = new Map()
    const docKey = r => r.id
    const edgeKey = r => JSON.stringify([r.id, r.verb, r.ref])
    // Capture a bounded contiguous prefix.
    let chars = 0
    for (const batch of this.sql.exec('SELECT row,obj,first,last,payload FROM inbox WHERE row>? ORDER BY row', head.packedThrough)) {
      if (chars + batch.payload.length > 8 << 20) break
      chars += batch.payload.length
      check(batch.row === head.packedThrough + 1 && batch.first === (streams.get(batch.obj) ?? 0) + 1, 'incomplete prefix')
      for (const input of JSON.parse(batch.payload)) {
        const { edges, ...r } = validate(input)
        const { id, gen, seq, type } = r
        docs.set(id, r)
        for (const [verb, ref, deleted] of edges) {
          const edge = { ns, branch, id, dir: 'out', verb, ref, type, gen, seq, deleted }
          rels.set(edgeKey(edge), edge)
        }
      }
      streams.set(batch.obj, batch.last)
      head.packedThrough = batch.row
    }
    const result = { ns, branch, written: 0, bytes: 0, compacted: 0, readBytes: 0, ranges: 0 }
    const writeTable = async ([table, edits, identity]) => {
      if (!edits.size) return
      const prev = head[table][0]
      const deltas = prev?.deltas ?? []
      const n = deltas.reduce((n, p) => n + p.rows, edits.size)
      const append = prev && deltas.length < 4 && n < prev.rows / 4 && n + prev.rows <= 16384
      if (prev && !append) {
        const { rows, stats } = await select(head, ranges(this.files), { ns, branch, table, includeDeleted: true })
        for (const row of rows) {
          const key = identity(row)
          if (!edits.has(key)) edits.set(key, row)
        }
        result.compacted++
        result.readBytes += stats.bytes
        result.ranges += stats.ranges
      }
      check(edits.size <= 16384, 'split packed partition before publishing')
      const sorted = [...edits.keys()].sort().map(k => edits.get(k))
      const buffer = encode(sorted)
      const stored = await putSegment(this.files, buffer, sorted.length)
      const file = append && table === 'rels' ? await annotate(stored, sorted) : stored
      head[table][0] = append ? { ...prev, deltas: [...deltas, file] } : file
      // Only attached to an internal reply after the source head commits.
      // Large, updated or replayed runs use the ordinary R2 reader.
      if (includeReceipt && !old && table === 'rels' && buffer.byteLength <= 65536) {
        let ascii = ''
        for (const byte of new Uint8Array(buffer)) ascii += String.fromCharCode(byte)
        result.inline = btoa(ascii)
      }
      result.written++
      result.bytes += file.size
    }
    const tables = [['docs', docs, docKey], ['rels', rels, edgeKey]]
    // At most two independent immutable uploads. Wait for both, even on
    // failure, before releasing the DO lock. The head is still a single CAS.
    if (parallelPuts) {
      const outcomes = await Promise.allSettled(tables.map(writeTable))
      for (const outcome of outcomes) if (outcome.status === 'rejected') throw outcome.reason
    } else for (const table of tables) await writeTable(table)
    check(!failBeforeHead, 'injected failure before commit')
    if (chars) {
      head.streams = Array.from(streams, ([obj, high]) => ({ obj, gen: 1, high, received: high }))
      const stored = await publishHead(this.files, key, old, head, 'packed publication raced')
      result.headBytes = stored.size
      if (result.inline) result.receipt = head
    }
    result.sqlWrites = this.sql.exec('UPDATE checkpoint SET published=? WHERE id=1', head.packedThrough).rowsWritten
    result.through = head.packedThrough
    return result
  }

  async fetch(request) {
    const path = new URL(request.url).pathname
    if (path === '/size') return Response.json(this.sql.databaseSize)
    if (path === '/pending') return Response.json(this.sql.exec(
      'SELECT ns,branch FROM checkpoint WHERE published < (SELECT max(row) FROM inbox)').toArray())
    const data = await request.json()
    if (path === '/ingest') return Response.json(this.ctx.storage.transactionSync(() => this.append(data)))
    check(path === '/publish', 'unexpected packed route')
    return this.ctx.blockConcurrencyWhile(async () => {
      try { return Response.json(await this.publish(data)) }
      catch (err) { return Response.json({ error: err.message }, { status: 500 }) }
    })
  }
}
