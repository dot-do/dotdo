import { check, headKey, publishHead } from './shared.mjs'
import { encode, putSegment, validate } from './projector.mjs'
import { ranges, select } from './reader.mjs'
import { annotate } from './indexing/prune.mjs'

const encoder = new TextEncoder()
const MAX_CACHE_BYTES = 16 << 20
const MAX_PUBLISH_CHARS = 8 << 20
const B64_CHUNK_SIZE = 0x4000

function bytesToBase64(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer)
  const chunks = []
  for (let i = 0; i < bytes.length; i += B64_CHUNK_SIZE) {
    chunks.push(String.fromCharCode.apply(null, bytes.subarray(i, i + B64_CHUNK_SIZE)))
  }
  return btoa(chunks.join(''))
}

function validateSourceBatch(rows) {
  check(Array.isArray(rows) && rows.length > 0 && rows.length <= 500, 'invalid source batch')
  const { ns, branch, obj, seq } = rows[0]
  check(branch && typeof obj === 'string' && !obj.includes(':'), 'invalid source owner')
  const items = new Array(rows.length)
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    const { edges, ...doc } = validate(row)
    check(row.ns === ns && row.branch === branch && row.obj === obj && row.gen === 1 &&
      row.seq === seq + i && row.id.startsWith(obj + ':'), 'invalid source batch')
    items[i] = { doc, edges }
  }
  const payload = JSON.stringify(rows)
  check(encoder.encode(payload).length <= 1 << 20, 'batch budget exceeded')
  return { payload, items }
}

// Used only on cold restart cache misses. append() already ran validate().
function unpackRow(input) {
  const { ns, branch = 'main', obj, type, id, gen, seq, deleted, data, content = '', act = '', h, rels } = input
  const body = JSON.parse(data)
  const status = typeof body.status === 'string' ? body.status : null
  const count = Number.isSafeInteger(body.count) ? body.count : null
  const doc = { ns, branch, obj, type, id, gen, seq, deleted, data, content, act, h: String(h), status, count }
  const edges = rels.map(({ verb, ref, deleted: edgeDeleted }) => [verb, ref, edgeDeleted])
  return { doc, edges }
}

function confirmedSeqFor(confirmedSeq, obj) {
  if (typeof confirmedSeq === 'number') {
    check(Number.isSafeInteger(confirmedSeq) && confirmedSeq >= 0, 'invalid confirmedSeq')
    return confirmedSeq
  }
  if (confirmedSeq instanceof Map) {
    const val = confirmedSeq.get(obj)
    if (val === undefined) return -1
    check(Number.isSafeInteger(val) && val >= 0, 'invalid confirmedSeq')
    return val
  }
  check(confirmedSeq && typeof confirmedSeq === 'object' && !Array.isArray(confirmedSeq), 'invalid confirmedSeq')
  if (!Object.hasOwn(confirmedSeq, obj)) return -1
  const val = confirmedSeq[obj]
  check(Number.isSafeInteger(val) && val >= 0, 'invalid confirmedSeq')
  return val
}

// Alternative for strictly ordered outboxes. One namespace and branch, fixed
// ownership, gen 1, owner:local-id, stable types checked by Source, exact batch
// boundaries on retry. No per-document SQLite state or per-event receipt.
export class Packed {
  constructor(ctx, env) {
    this.ctx = ctx
    this.files = env.FILES
    this.sql = ctx.storage.sql
    this.inboxCache = new Map()
    this.cacheChars = 0
    this._publishQueue = Promise.resolve()
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS inbox(
        row INTEGER PRIMARY KEY, obj TEXT, first INTEGER, last INTEGER, payload TEXT, UNIQUE(obj,first)
      );
      CREATE TABLE IF NOT EXISTS checkpoint(id INTEGER PRIMARY KEY, ns TEXT, branch TEXT, published INTEGER);
      CREATE TABLE IF NOT EXISTS pruned_streams(
        obj TEXT PRIMARY KEY, high INTEGER NOT NULL, batches INTEGER NOT NULL
      );
    `)
  }

  _cachePut(row, chars, items) {
    if (chars > MAX_CACHE_BYTES) return
    while (this.cacheChars + chars > MAX_CACHE_BYTES && this.inboxCache.size) {
      const oldestKey = this.inboxCache.keys().next().value
      const oldest = this.inboxCache.get(oldestKey)
      this.inboxCache.delete(oldestKey)
      this.cacheChars -= oldest.chars
    }
    this.inboxCache.set(row, { chars, items })
    this.cacheChars += chars
  }

  _cacheEvictThrough(maxRow) {
    for (const [row, entry] of this.inboxCache) {
      if (row <= maxRow) {
        this.inboxCache.delete(row)
        this.cacheChars -= entry.chars
      }
    }
  }

  append(rows) {
    const { payload, items } = validateSourceBatch(rows)
    const { ns, branch, obj, seq } = rows[0]
    const [state] = this.sql.exec('SELECT ns,branch,published FROM checkpoint')
    check(!state || (state.ns === ns && state.branch === branch), 'one scope per packed writer')
    const [old] = this.sql.exec('SELECT payload FROM inbox WHERE obj=? AND first=?', obj, seq)
    if (old) {
      check(payload === old.payload, 'conflicting replay')
      return { accepted: 0, sqlWrites: 0 }
    }
    const [pruned] = this.sql.exec('SELECT high FROM pruned_streams WHERE obj=?', obj)
    const [prev] = this.sql.exec('SELECT last FROM inbox WHERE obj=? ORDER BY first DESC LIMIT 1', obj)
    const prevLast = Math.max(prev?.last ?? 0, pruned?.high ?? 0)
    check(seq === prevLast + 1, 'gap or overlapping batch')
    const [maxRow] = this.sql.exec('SELECT max(row) AS m FROM inbox')
    const nextRow = Math.max(maxRow?.m ?? 0, state?.published ?? 0) + 1
    let sqlWrites = 0
    if (!state) sqlWrites += this.sql.exec('INSERT INTO checkpoint VALUES(1,?,?,0)', ns, branch).rowsWritten
    const insert = this.sql.exec(
      'INSERT INTO inbox(row,obj,first,last,payload) VALUES(?,?,?,?,?)',
      nextRow, obj, seq, rows.at(-1).seq, payload,
    )
    sqlWrites += insert.rowsWritten
    this._cachePut(nextRow, payload.length, items)
    return { accepted: rows.length, sqlWrites }
  }

  // Invariant R-3: NEVER prune rows with seq > confirmedSeq, and never prune
  // rows that have not been published to the R2 Parquet checkpoint.
  pruneArchived(confirmedSeq) {
    if (typeof confirmedSeq === 'number') {
      check(Number.isSafeInteger(confirmedSeq) && confirmedSeq >= 0, 'invalid confirmedSeq')
    } else if (confirmedSeq instanceof Map) {
      for (const val of confirmedSeq.values()) {
        check(Number.isSafeInteger(val) && val >= 0, 'invalid confirmedSeq')
      }
    } else {
      check(confirmedSeq && typeof confirmedSeq === 'object' && !Array.isArray(confirmedSeq), 'invalid confirmedSeq')
      for (const val of Object.values(confirmedSeq)) {
        check(Number.isSafeInteger(val) && val >= 0, 'invalid confirmedSeq')
      }
    }
    return this.ctx.storage.transactionSync(() => {
      const [state] = this.sql.exec('SELECT published FROM checkpoint')
      if (!state || state.published <= 0) return { prunedBatches: 0, prunedRows: 0, sqlWrites: 0 }
      const candidates = this.sql.exec(
        'SELECT row,obj,first,last FROM inbox WHERE row<=? ORDER BY obj,row',
        state.published,
      ).toArray()
      const byObj = new Map()
      for (const c of candidates) {
        const ceil = confirmedSeqFor(confirmedSeq, c.obj)
        if (ceil < 0) continue
        if (c.last > ceil) continue
        let list = byObj.get(c.obj)
        if (!list) byObj.set(c.obj, list = [])
        list.push(c)
      }
      let prunedBatches = 0, prunedRows = 0, sqlWrites = 0, maxPrunedRow = 0
      for (const [obj, list] of byObj) {
        const [prior] = this.sql.exec('SELECT high,batches FROM pruned_streams WHERE obj=?', obj)
        let high = prior?.high ?? 0
        let batches = prior?.batches ?? 0
        const toDelete = []
        // Prune only a contiguous prefix from the earliest retained batch per owner.
        for (const item of list) {
          if (item.first !== high + 1) break
          high = item.last
          batches++
          prunedRows += item.last - item.first + 1
          toDelete.push(item.row)
          if (item.row > maxPrunedRow) maxPrunedRow = item.row
        }
        if (!toDelete.length) continue
        sqlWrites += this.sql.exec(
          'INSERT INTO pruned_streams(obj,high,batches) VALUES(?,?,?) ON CONFLICT(obj) DO UPDATE SET high=excluded.high, batches=excluded.batches',
          obj, high, batches,
        ).rowsWritten
        for (const row of toDelete) {
          sqlWrites += this.sql.exec('DELETE FROM inbox WHERE row=?', row).rowsWritten
        }
        prunedBatches += toDelete.length
      }
      if (maxPrunedRow > 0) this._cacheEvictThrough(maxPrunedRow)
      return { prunedBatches, prunedRows, sqlWrites }
    })
  }

  _snapshotInbox(ns, branch, head, statePublished) {
    const streams = new Map(head.streams.map(s => [s.obj, s.high]))
    // A lost checkpoint can follow a successful R2 commit. Row numbers alone
    // cannot identify its prefix if the inbox was rebuilt from source batches.
    if (head.packedThrough > statePublished) {
      const merged = new Map()
      for (const p of this.sql.exec('SELECT obj,high,batches FROM pruned_streams')) {
        merged.set(p.obj, { high: p.high, batches: p.batches })
      }
      for (const p of this.sql.exec(
        'SELECT obj,max(last) AS high,count(*) AS batches FROM inbox WHERE row<=? GROUP BY obj',
        head.packedThrough,
      )) {
        const prev = merged.get(p.obj)
        if (prev) {
          prev.high = Math.max(prev.high, p.high)
          prev.batches += p.batches
        } else {
          merged.set(p.obj, { high: p.high, batches: p.batches })
        }
      }
      let totalBatches = 0
      let matches = merged.size === streams.size
      for (const [obj, info] of merged) {
        if (streams.get(obj) !== info.high) matches = false
        totalBatches += info.batches
      }
      check(matches && totalBatches === head.packedThrough, 'packed inbox does not match published prefix')
    }
    const docs = new Map(), rels = new Map()
    const edgeKey = r => JSON.stringify([r.id, r.verb, r.ref])
    // Capture a bounded contiguous prefix.
    let chars = 0
    let through = head.packedThrough
    for (const batch of this.sql.exec('SELECT row,obj,first,last FROM inbox WHERE row>? ORDER BY row', through)) {
      let cached = this.inboxCache.get(batch.row)
      let batchChars, items
      if (cached) {
        batchChars = cached.chars
        items = cached.items
      } else {
        const rowData = this.sql.exec('SELECT payload FROM inbox WHERE row=?', batch.row).one()
        batchChars = rowData.payload.length
        if (chars + batchChars > MAX_PUBLISH_CHARS) break
        items = JSON.parse(rowData.payload).map(unpackRow)
      }
      if (chars + batchChars > MAX_PUBLISH_CHARS) break
      chars += batchChars
      check(batch.row === through + 1 && batch.first === (streams.get(batch.obj) ?? 0) + 1, 'incomplete prefix')
      for (const { doc, edges } of items) {
        const { id, gen, seq, type } = doc
        docs.set(id, doc)
        for (const [verb, ref, deleted] of edges) {
          const edge = { ns, branch, id, dir: 'out', verb, ref, type, gen, seq, deleted }
          rels.set(edgeKey(edge), edge)
        }
      }
      streams.set(batch.obj, batch.last)
      through = batch.row
    }
    return { docs, rels, streams, through, chars }
  }

  _serializePublish(fn) {
    const run = this._publishQueue.then(fn, fn)
    this._publishQueue = run.then(() => undefined, () => undefined)
    return run
  }

  publish(args) {
    return this._serializePublish(() => this._publishSerialized(args))
  }

  async _publishSerialized({ ns, branch, failBeforeHead, parallelPuts = true, includeReceipt = false }) {
    const state = this.sql.exec('SELECT * FROM checkpoint').one()
    check(ns === state.ns && branch === state.branch, 'wrong packed scope')
    const key = await headKey(ns, branch)
    const writer = this.ctx.id.toString()
    // R2 GET executes completely outside blockConcurrencyWhile so intake is never blocked.
    const old = await this.files.get(key)
    const head = old ? await old.json() : {
      ns, branch, writer, buckets: 1, docs: {}, rels: {}, streams: [], packedThrough: 0, reverseEdges: 'global',
    }
    check(head.writer === writer && head.ns === ns && head.branch === branch &&
      head.packedThrough >= state.published, 'wrong or missing packed head')

    // Synchronous snapshot inside blockConcurrencyWhile releases immediately before any R2 I/O.
    const snap = await this.ctx.blockConcurrencyWhile(async () =>
      this._snapshotInbox(ns, branch, head, state.published))
    const { docs, rels, streams, through, chars } = snap
    head.packedThrough = through

    const docKey = r => r.id
    const edgeKey = r => JSON.stringify([r.id, r.verb, r.ref])
    const result = { ns, branch, written: 0, bytes: 0, compacted: 0, readBytes: 0, ranges: 0 }
    const writeTable = async ([table, edits, identity]) => {
      if (!edits.size) return
      const prev = head[table][0]
      const deltas = prev?.deltas ?? []
      const n = deltas.reduce((sum, p) => sum + p.rows, edits.size)
      const append = prev && deltas.length < 4 && n < prev.rows / 4 && n + prev.rows <= 16384
      if (prev && !append) {
        const { rows, stats } = await select(head, ranges(this.files), { ns, branch, table, includeDeleted: true })
        for (const row of rows) {
          const id = identity(row)
          if (!edits.has(id)) edits.set(id, row)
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
        result.inline = bytesToBase64(buffer)
      }
      result.written++
      result.bytes += file.size
    }
    const tables = [['docs', docs, docKey], ['rels', rels, edgeKey]]
    // At most two independent immutable uploads. Wait for both, even on
    // failure, before publishing head. The head is still a single CAS.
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
    // Synchronous checkpoint commit strictly after R2 head CAS succeeds.
    result.sqlWrites = await this.ctx.blockConcurrencyWhile(async () => {
      const res = this.sql.exec('UPDATE checkpoint SET published=max(published,?) WHERE id=1', through)
      this._cacheEvictThrough(through)
      return res.rowsWritten
    })
    result.through = through
    return result
  }

  async fetch(request) {
    const path = new URL(request.url).pathname
    if (path === '/size') return Response.json(this.sql.databaseSize)
    if (path === '/pending') return Response.json(this.sql.exec(
      'SELECT ns,branch FROM checkpoint WHERE published < (SELECT max(row) FROM inbox)').toArray())
    const data = await request.json()
    if (path === '/ingest') return Response.json(this.ctx.storage.transactionSync(() => this.append(data)))
    if (path === '/prune') {
      try { return Response.json(this.pruneArchived(data?.confirmedSeq ?? data)) }
      catch (err) { return Response.json({ error: err.message }, { status: 400 }) }
    }
    check(path === '/publish', 'unexpected packed route')
    try { return Response.json(await this.publish(data)) }
    catch (err) { return Response.json({ error: err.message }, { status: 500 }) }
  }
}
