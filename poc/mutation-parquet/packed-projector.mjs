import { check, digest, finishAll, headKey, MAX_ROWS, outgoingKey, publishHead } from './shared.mjs'
import { encode, publishLocked, putSegment, serializeSourceBatch, validate } from './projector.mjs'
import { defaultCompaction } from './policy.mjs'
import { ranges, select } from './reader.mjs'
import { annotate } from './indexing/prune.mjs'

// Each owner has its own chain. Interleaving owners is harmless, changing even
// one batch boundary or payload must invalidate a recovered checkpoint.
async function hashBatch(hashes, { obj, payload }) {
  hashes.set(obj, await digest((hashes.get(obj) ?? '') + payload))
}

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
      CREATE TABLE IF NOT EXISTS checkpoint(id INTEGER PRIMARY KEY, ns TEXT, branch TEXT, published INTEGER, etag TEXT);
    `)
    if (!this.sql.exec('SELECT * FROM checkpoint LIMIT 0').columnNames.includes('etag')) {
      this.sql.exec('ALTER TABLE checkpoint ADD COLUMN etag TEXT')
    }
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
    if (!state) sqlWrites += this.sql.exec('INSERT INTO checkpoint VALUES(1,?,?,0,NULL)', ns, branch).rowsWritten
    sqlWrites += this.sql.exec('INSERT INTO inbox(obj,first,last,payload) VALUES(?,?,?,?)',
      obj, seq, rows.at(-1).seq, payload).rowsWritten
    return { accepted: rows.length, sqlWrites }
  }

  async prefixHashes(head, { published, etag }, old) {
    const saved = new Map(Object.entries(head.packedHashes ?? {}))
    if (!old) return saved
    if (published === head.packedThrough && etag) {
      check(old.etag === etag, 'changed packed head at checkpoint')
      return saved
    }

    // A lost checkpoint needs a byte-for-byte replay. Older heads can only
    // acquire their first hashes while the original checkpoint is intact.
    const hashes = new Map(), highs = new Map()
    let count = 0
    for (const batch of this.sql.exec('SELECT obj,last,payload FROM inbox WHERE row<=? ORDER BY row', head.packedThrough)) {
      await hashBatch(hashes, batch)
      highs.set(batch.obj, batch.last)
      count++
    }
    const legacy = !etag && !head.packedHashes && published === head.packedThrough
    const matches = head.streams.every(({ obj, high }) => highs.get(obj) === high &&
      (legacy || hashes.get(obj) === saved.get(obj)))
    check(count === head.packedThrough && highs.size === head.streams.length && matches,
      'packed inbox does not match published prefix')
    return hashes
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
    const hashes = await this.prefixHashes(head, state, old)
    const docs = new Map(), rels = new Map()
    // Capture a bounded contiguous prefix.
    let bytes = 0
    const pending = this.sql.exec(`SELECT row,obj,first,last,payload,length(CAST(payload AS BLOB)) AS size
      FROM inbox WHERE row>? ORDER BY row`, head.packedThrough)
    for (const batch of pending) {
      if (bytes + batch.size > 8 << 20) break
      bytes += batch.size
      check(batch.row === head.packedThrough + 1 && batch.first === (streams.get(batch.obj) ?? 0) + 1, 'incomplete prefix')
      await hashBatch(hashes, batch)
      for (const input of JSON.parse(batch.payload)) {
        const { edges, ...r } = validate(input)
        const { id, gen, seq, type } = r
        docs.set(id, r)
        for (const [verb, ref, deleted] of edges) {
          const edge = { ns, branch, id, dir: 'out', verb, ref, type, gen, seq, deleted }
          rels.set(outgoingKey(edge), edge)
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
      const { maxDeltas, compactRatio } = defaultCompaction
      const append = prev && deltas.length < maxDeltas && n < prev.rows * compactRatio && n + prev.rows <= MAX_ROWS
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
      check(edits.size <= MAX_ROWS, 'split packed partition before publishing')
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
    const tables = [['docs', docs, row => row.id], ['rels', rels, outgoingKey]]
    // At most two independent immutable uploads. Wait for both, even on
    // failure, before releasing the DO lock. The head is still a single CAS.
    if (parallelPuts) await finishAll(tables.map(writeTable))
    else for (const table of tables) await writeTable(table)
    check(!failBeforeHead, 'injected failure before commit')
    let stored = old
    if (bytes) {
      head.packedHashes = Object.fromEntries(hashes)
      head.streams = Array.from(streams, ([obj, high]) => ({ obj, gen: 1, high, received: high }))
      stored = await publishHead(this.files, key, old, head, 'packed publication raced')
      result.headBytes = stored.size
      if (result.inline) result.receipt = head
    }
    result.through = head.packedThrough
    // A no-op must not mark a legacy head as upgraded before it carries hashes.
    result.sqlWrites = state.published === result.through ? 0 : this.sql.exec(
      'UPDATE checkpoint SET published=?,etag=? WHERE id=1', result.through, stored.etag).rowsWritten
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
    return publishLocked(this.ctx, () => this.publish(data))
  }
}
