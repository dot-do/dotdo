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

function validateConfirmedSeq(confirmedSeq) {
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
}

function epochTable(epoch) {
  check(Number.isSafeInteger(epoch) && epoch >= 1, 'invalid epoch')
  return `inbox_e${epoch}`
}

function batchKey(obj, first) {
  return `${obj}\0${first}`
}

function emptyEpochStats() {
  return {
    minRow: 0, maxRow: 0, minSeq: 0, maxSeq: 0,
    batches: 0, rows: 0, bytes: 0, ownerBounds: new Map(),
  }
}

function recordEpochBatch(stats, row, obj, first, last, bytes) {
  if (stats.batches === 0) {
    stats.minRow = row
    stats.maxRow = row
    stats.minSeq = first
    stats.maxSeq = last
  } else {
    if (row < stats.minRow) stats.minRow = row
    if (row > stats.maxRow) stats.maxRow = row
    if (first < stats.minSeq) stats.minSeq = first
    if (last > stats.maxSeq) stats.maxSeq = last
  }
  stats.batches++
  stats.rows += last - first + 1
  stats.bytes += bytes
  const prev = stats.ownerBounds.get(obj)
  if (prev) {
    if (first < prev.min) prev.min = first
    if (last > prev.max) prev.max = last
    prev.batches++
  } else {
    stats.ownerBounds.set(obj, { min: first, max: last, batches: 1 })
  }
}

function serializeOwnerBounds(ownerBounds) {
  const out = {}
  for (const [obj, b] of ownerBounds) out[obj] = b
  return JSON.stringify(out)
}

function parseOwnerBounds(json) {
  const parsed = JSON.parse(json)
  const map = new Map()
  for (const [obj, b] of Object.entries(parsed)) map.set(obj, b)
  return map
}

// Alternative for strictly ordered outboxes. One namespace and branch, fixed
// ownership, gen 1, owner:local-id, stable types checked by Source, exact batch
// boundaries on retry. No per-document SQLite state or per-event receipt.
export class Packed {
  constructor(ctx, env, options = {}) {
    this.ctx = ctx
    this.files = env.FILES
    this.sql = ctx.storage.sql
    this.gcMode = options.gcMode ?? env?.GC_MODE ?? 'epoch-drop'
    check(this.gcMode === 'epoch-drop' || this.gcMode === 'delete', 'invalid gcMode')
    this.epochMaxBatches = options.epochMaxBatches ?? env?.EPOCH_MAX_BATCHES ?? 64
    check(Number.isSafeInteger(this.epochMaxBatches) && this.epochMaxBatches >= 1, 'invalid epochMaxBatches')
    this.epochMaxBytes = options.epochMaxBytes ?? env?.EPOCH_MAX_BYTES ?? (16 << 20)
    check(Number.isSafeInteger(this.epochMaxBytes) && this.epochMaxBytes >= 1, 'invalid epochMaxBytes')
    this.coalesceMs = options.coalesceMs ?? env?.COALESCE_MS ?? 0
    check(Number.isSafeInteger(this.coalesceMs) && this.coalesceMs >= 0, 'invalid coalesceMs')
    this.maxBatchRows = options.maxBatchRows ?? env?.MAX_BATCH_ROWS ?? 500
    check(Number.isSafeInteger(this.maxBatchRows) && this.maxBatchRows >= 1 && this.maxBatchRows <= 500, 'invalid maxBatchRows')
    this.inboxCache = new Map()
    this.cacheChars = 0
    this._publishQueue = Promise.resolve()
    this._epochLoaded = false
    this._activeEpoch = 1
    this._activeTableReady = false
    this._activeRowPersisted = false
    this._activeStats = emptyEpochStats()
    this._maxRow = 0
    this._streamLast = new Map()
    this._batchLoc = new Map()
    this._coalesceBuffers = new Map()
    this._coalesceTimer = null
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS checkpoint(id INTEGER PRIMARY KEY, ns TEXT, branch TEXT, published INTEGER);
      CREATE TABLE IF NOT EXISTS pruned_streams(
        obj TEXT PRIMARY KEY, high INTEGER NOT NULL, batches INTEGER NOT NULL
      ) WITHOUT ROWID;
    `)
    if (this.gcMode === 'delete') {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS inbox(
          row INTEGER PRIMARY KEY, obj TEXT, first INTEGER, last INTEGER, payload TEXT, UNIQUE(obj,first)
        );
      `)
    } else {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS epochs(
          epoch INTEGER PRIMARY KEY,
          state TEXT NOT NULL,
          min_row INTEGER NOT NULL,
          max_row INTEGER NOT NULL,
          min_seq INTEGER NOT NULL,
          max_seq INTEGER NOT NULL,
          batches INTEGER NOT NULL,
          rows INTEGER NOT NULL,
          bytes INTEGER NOT NULL,
          owner_bounds TEXT NOT NULL
        );
      `)
    }
  }

  _loadEpochIndex() {
    if (this._epochLoaded || this.gcMode !== 'epoch-drop') return
    this._activeStats = emptyEpochStats()
    this._maxRow = 0
    this._streamLast = new Map()
    this._batchLoc = new Map()
    this._activeTableReady = false
    this._activeRowPersisted = false

    const [maxRowMeta] = this.sql.exec('SELECT max(epoch) AS m FROM epochs')
    const allLive = this.sql.exec(
      "SELECT epoch,state,min_row,max_row,min_seq,max_seq,batches,rows,bytes,owner_bounds FROM epochs WHERE state!='dropped' ORDER BY epoch ASC",
    ).toArray()

    const active = allLive.find(e => e.state === 'active')
    this._activeEpoch = active ? active.epoch : (maxRowMeta?.m ?? 0) + 1
    this._activeRowPersisted = Boolean(active)

    for (const ep of allLive) {
      const tbl = epochTable(ep.epoch)
      const [exists] = this.sql.exec(
        "SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name=?", tbl,
      )
      if (!exists) continue
      if (ep.epoch === this._activeEpoch) this._activeTableReady = true
      const rows = this.sql.exec(
        `SELECT row,obj,first,last,length(payload) AS bytes FROM ${tbl} ORDER BY row`,
      ).toArray()
      for (const r of rows) {
        if (r.row > this._maxRow) this._maxRow = r.row
        const prev = this._streamLast.get(r.obj) ?? 0
        if (r.last > prev) this._streamLast.set(r.obj, r.last)
        this._batchLoc.set(batchKey(r.obj, r.first), { epoch: ep.epoch, row: r.row })
        if (ep.epoch === this._activeEpoch) {
          recordEpochBatch(this._activeStats, r.row, r.obj, r.first, r.last, r.bytes)
        }
      }
    }
    this._epochLoaded = true
  }

  _ensureActiveEpochTable() {
    const tbl = epochTable(this._activeEpoch)
    if (!this._activeTableReady) {
      this.sql.exec(
        `CREATE TABLE IF NOT EXISTS ${tbl}(row INTEGER PRIMARY KEY, obj TEXT NOT NULL, first INTEGER NOT NULL, last INTEGER NOT NULL, payload TEXT NOT NULL)`,
      )
      this._activeTableReady = true
    }
    let sqlWrites = 0
    if (!this._activeRowPersisted) {
      sqlWrites += this.sql.exec(
        "INSERT INTO epochs(epoch,state,min_row,max_row,min_seq,max_seq,batches,rows,bytes,owner_bounds) VALUES(?,?,?,?,?,?,?,?,?,?)",
        this._activeEpoch, 'active', 0, 0, 0, 0, 0, 0, 0, '{}',
      ).rowsWritten
      this._activeRowPersisted = true
    }
    return { tbl, sqlWrites }
  }

  rotateEpoch() {
    if (this.gcMode !== 'epoch-drop') return { rotated: false, sqlWrites: 0 }
    this._loadEpochIndex()
    if (this._activeStats.batches === 0) {
      return { rotated: false, epoch: this._activeEpoch, sqlWrites: 0 }
    }
    return this.ctx.storage.transactionSync(() => {
      const s = this._activeStats
      const sealedEpoch = this._activeEpoch
      const sqlWrites = this.sql.exec(
        "UPDATE epochs SET state='sealed',min_row=?,max_row=?,min_seq=?,max_seq=?,batches=?,rows=?,bytes=?,owner_bounds=? WHERE epoch=?",
        s.minRow, s.maxRow, s.minSeq, s.maxSeq, s.batches, s.rows, s.bytes,
        serializeOwnerBounds(s.ownerBounds), sealedEpoch,
      ).rowsWritten
      this._activeEpoch = sealedEpoch + 1
      this._activeStats = emptyEpochStats()
      this._activeTableReady = false
      this._activeRowPersisted = false
      return {
        rotated: true, sealedEpoch, nextEpoch: this._activeEpoch,
        batches: s.batches, rows: s.rows, bytes: s.bytes, sqlWrites,
      }
    })
  }

  epochs() {
    if (this.gcMode !== 'epoch-drop') return { gcMode: this.gcMode, epochs: [] }
    this._loadEpochIndex()
    const rows = this.sql.exec(
      'SELECT epoch,state,min_row,max_row,min_seq,max_seq,batches,rows,bytes,owner_bounds FROM epochs ORDER BY epoch ASC',
    ).toArray().map(ep => {
      if (ep.epoch === this._activeEpoch && ep.state === 'active') {
        const s = this._activeStats
        return {
          epoch: ep.epoch, state: ep.state,
          min_row: s.minRow, max_row: s.maxRow, min_seq: s.minSeq, max_seq: s.maxSeq,
          batches: s.batches, rows: s.rows, bytes: s.bytes,
          owner_bounds: Object.fromEntries(s.ownerBounds),
        }
      }
      return { ...ep, owner_bounds: JSON.parse(ep.owner_bounds) }
    })
    return { gcMode: this.gcMode, activeEpoch: this._activeEpoch, epochs: rows }
  }

  enqueue(rows) {
    validateSourceBatch(rows)
    if (this.coalesceMs <= 0) {
      return Promise.resolve(this.ctx.storage.transactionSync(() => this.append(rows)))
    }
    const key = batchKey(rows[0].ns + '\0' + rows[0].branch, rows[0].obj)
    return new Promise((resolve, reject) => {
      let buf = this._coalesceBuffers.get(key)
      if (buf) {
        const expectedSeq = buf.rows.at(-1).seq + 1
        if (rows[0].seq !== expectedSeq || buf.rows.length + rows.length > this.maxBatchRows) {
          this._flushOwnerBuffer(key)
          buf = undefined
        }
      }
      if (!buf) {
        buf = { rows: [], waiters: [] }
        this._coalesceBuffers.set(key, buf)
      }
      buf.rows.push(...rows)
      buf.waiters.push({ resolve, reject, count: rows.length })
      if (buf.rows.length >= this.maxBatchRows) {
        this._flushOwnerBuffer(key)
      } else if (!this._coalesceTimer) {
        this._coalesceTimer = setTimeout(() => this.flushCoalesced(), this.coalesceMs)
      }
    })
  }

  _flushOwnerBuffer(key) {
    const buf = this._coalesceBuffers.get(key)
    if (!buf) return
    this._coalesceBuffers.delete(key)
    if (this._coalesceBuffers.size === 0 && this._coalesceTimer) {
      clearTimeout(this._coalesceTimer)
      this._coalesceTimer = null
    }
    try {
      const result = this.ctx.storage.transactionSync(() => this.append(buf.rows))
      for (const w of buf.waiters) w.resolve({ accepted: result.accepted ? w.count : 0, sqlWrites: result.sqlWrites, coalesced: true, batchSize: buf.rows.length })
    } catch (err) {
      for (const w of buf.waiters) w.reject(err)
    }
  }

  flushCoalesced() {
    if (this._coalesceTimer) {
      clearTimeout(this._coalesceTimer)
      this._coalesceTimer = null
    }
    const keys = [...this._coalesceBuffers.keys()]
    for (const key of keys) this._flushOwnerBuffer(key)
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
    const last = rows.at(-1).seq
    const [state] = this.sql.exec('SELECT ns,branch,published FROM checkpoint')
    check(!state || (state.ns === ns && state.branch === branch), 'one scope per packed writer')

    if (this.gcMode === 'epoch-drop') {
      this._loadEpochIndex()
      const existing = this._batchLoc.get(batchKey(obj, seq))
      if (existing) {
        const [old] = this.sql.exec(
          `SELECT payload FROM ${epochTable(existing.epoch)} WHERE row=?`, existing.row,
        )
        check(old && payload === old.payload, 'conflicting replay')
        return { accepted: 0, sqlWrites: 0 }
      }
      const [pruned] = this.sql.exec('SELECT high FROM pruned_streams WHERE obj=?', obj)
      const prevLast = Math.max(this._streamLast.get(obj) ?? 0, pruned?.high ?? 0)
      check(seq === prevLast + 1, 'gap or overlapping batch')
      let sqlWrites = 0
      if (this._activeStats.batches > 0 &&
          (this._activeStats.batches >= this.epochMaxBatches ||
           this._activeStats.bytes + payload.length > this.epochMaxBytes)) {
        sqlWrites += this.rotateEpoch().sqlWrites
      }
      const nextRow = Math.max(this._maxRow, state?.published ?? 0) + 1
      if (!state) sqlWrites += this.sql.exec('INSERT INTO checkpoint VALUES(1,?,?,0)', ns, branch).rowsWritten
      const ready = this._ensureActiveEpochTable()
      sqlWrites += ready.sqlWrites
      const insert = this.sql.exec(
        `INSERT INTO ${ready.tbl}(row,obj,first,last,payload) VALUES(?,?,?,?,?)`,
        nextRow, obj, seq, last, payload,
      )
      sqlWrites += insert.rowsWritten
      this._maxRow = nextRow
      this._streamLast.set(obj, last)
      this._batchLoc.set(batchKey(obj, seq), { epoch: this._activeEpoch, row: nextRow })
      recordEpochBatch(this._activeStats, nextRow, obj, seq, last, payload.length)
      this._cachePut(nextRow, payload.length, items)
      return { accepted: rows.length, sqlWrites, epoch: this._activeEpoch }
    }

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
      nextRow, obj, seq, last, payload,
    )
    sqlWrites += insert.rowsWritten
    this._cachePut(nextRow, payload.length, items)
    return { accepted: rows.length, sqlWrites }
  }

  // Invariant R-3: NEVER prune rows with seq > confirmedSeq, and never prune
  // rows that have not been published to the R2 Parquet checkpoint.
  pruneArchived(confirmedSeq) {
    validateConfirmedSeq(confirmedSeq)
    if (this.gcMode === 'epoch-drop') return this._pruneEpochDrop(confirmedSeq)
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

  _pruneEpochDrop(confirmedSeq) {
    return this.ctx.storage.transactionSync(() => {
      const [state] = this.sql.exec('SELECT published FROM checkpoint')
      if (!state || state.published <= 0) {
        return { prunedBatches: 0, prunedRows: 0, droppedEpochs: 0, dropWrites: 0, sqlWrites: 0 }
      }
      this._loadEpochIndex()
      const liveEpochs = this.sql.exec(
        "SELECT epoch,state,min_row,max_row,min_seq,max_seq,batches,rows,bytes,owner_bounds FROM epochs WHERE state!='dropped' ORDER BY epoch ASC",
      ).toArray()
      let prunedBatches = 0, prunedRows = 0, droppedEpochs = 0
      let dropWrites = 0, sqlWrites = 0, maxPrunedRow = 0
      const droppedEpochSet = new Set()

      for (const ep of liveEpochs) {
        const isActive = ep.epoch === this._activeEpoch && ep.state === 'active'
        const minRow = isActive ? this._activeStats.minRow : ep.min_row
        const maxRow = isActive ? this._activeStats.maxRow : ep.max_row
        const minSeq = isActive ? this._activeStats.minSeq : ep.min_seq
        const maxSeq = isActive ? this._activeStats.maxSeq : ep.max_seq
        const batches = isActive ? this._activeStats.batches : ep.batches
        const rows = isActive ? this._activeStats.rows : ep.rows
        const bytes = isActive ? this._activeStats.bytes : ep.bytes
        const ownerBounds = isActive ? this._activeStats.ownerBounds : parseOwnerBounds(ep.owner_bounds)

        if (batches === 0) continue
        // R-3 check 1: never drop an epoch with any unpublished row.
        if (maxRow > state.published) break
        // R-3 check 2: never drop an epoch with any row above confirmedSeq.
        if (typeof confirmedSeq === 'number' && maxSeq > confirmedSeq) break
        let safe = true
        for (const [obj, b] of ownerBounds) {
          const ceil = confirmedSeqFor(confirmedSeq, obj)
          if (ceil < 0 || b.max > ceil) { safe = false; break }
          const [prior] = this.sql.exec('SELECT high FROM pruned_streams WHERE obj=?', obj)
          if (b.min !== (prior?.high ?? 0) + 1) { safe = false; break }
        }
        if (!safe) break

        for (const [obj, b] of ownerBounds) {
          sqlWrites += this.sql.exec(
            'INSERT INTO pruned_streams(obj,high,batches) VALUES(?,?,?) ON CONFLICT(obj) DO UPDATE SET high=excluded.high, batches=pruned_streams.batches + excluded.batches',
            obj, b.max, b.batches,
          ).rowsWritten
        }
        sqlWrites += this.sql.exec(
          "UPDATE epochs SET state='dropped',min_row=?,max_row=?,min_seq=?,max_seq=?,batches=?,rows=?,bytes=?,owner_bounds=? WHERE epoch=?",
          minRow, maxRow, minSeq, maxSeq, batches, rows, bytes,
          serializeOwnerBounds(ownerBounds), ep.epoch,
        ).rowsWritten
        const dropRes = this.sql.exec(`DROP TABLE IF EXISTS ${epochTable(ep.epoch)}`)
        dropWrites += dropRes.rowsWritten
        sqlWrites += dropRes.rowsWritten
        droppedEpochSet.add(ep.epoch)
        prunedBatches += batches
        prunedRows += rows
        droppedEpochs++
        if (maxRow > maxPrunedRow) maxPrunedRow = maxRow

        if (isActive) {
          this._activeEpoch = ep.epoch + 1
          this._activeStats = emptyEpochStats()
          this._activeTableReady = false
          this._activeRowPersisted = false
        }
      }

      if (droppedEpochs > 0) {
        for (const [k, loc] of this._batchLoc) {
          if (droppedEpochSet.has(loc.epoch)) this._batchLoc.delete(k)
        }
        if (maxPrunedRow > 0) this._cacheEvictThrough(maxPrunedRow)
      }
      return { prunedBatches, prunedRows, droppedEpochs, dropWrites, sqlWrites }
    })
  }

  _snapshotInbox(ns, branch, head, statePublished) {
    const streams = new Map(head.streams.map(s => [s.obj, s.high]))
    // A lost checkpoint can follow a successful R2 commit. Row numbers alone
    // cannot identify its prefix if the inbox was rebuilt from source batches.
    if (this.gcMode === 'epoch-drop') {
      this._loadEpochIndex()
      const liveEpochs = this.sql.exec(
        "SELECT epoch,state,max_row FROM epochs WHERE state!='dropped' ORDER BY epoch ASC",
      ).toArray()
      if (head.packedThrough > statePublished) {
        const merged = new Map()
        for (const p of this.sql.exec('SELECT obj,high,batches FROM pruned_streams')) {
          merged.set(p.obj, { high: p.high, batches: p.batches })
        }
        for (const ep of liveEpochs) {
          const tbl = epochTable(ep.epoch)
          const [exists] = this.sql.exec("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name=?", tbl)
          if (!exists) continue
          for (const p of this.sql.exec(
            `SELECT obj,max(last) AS high,count(*) AS batches FROM ${tbl} WHERE row<=? GROUP BY obj`,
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
      let chars = 0
      let through = head.packedThrough
      let full = false
      for (const ep of liveEpochs) {
        if (full) break
        const isActive = ep.epoch === this._activeEpoch && ep.state === 'active'
        const epMaxRow = isActive ? this._activeStats.maxRow : ep.max_row
        if (epMaxRow > 0 && epMaxRow <= through) continue
        const tbl = epochTable(ep.epoch)
        const [exists] = this.sql.exec("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name=?", tbl)
        if (!exists) continue
        for (const batch of this.sql.exec(`SELECT row,obj,first,last FROM ${tbl} WHERE row>? ORDER BY row`, through)) {
          let cached = this.inboxCache.get(batch.row)
          let batchChars, items
          if (cached) {
            batchChars = cached.chars
            items = cached.items
          } else {
            const rowData = this.sql.exec(`SELECT payload FROM ${tbl} WHERE row=?`, batch.row).one()
            batchChars = rowData.payload.length
            if (chars + batchChars > MAX_PUBLISH_CHARS) { full = true; break }
            items = JSON.parse(rowData.payload).map(unpackRow)
          }
          if (chars + batchChars > MAX_PUBLISH_CHARS) { full = true; break }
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
      }
      return { docs, rels, streams, through, chars }
    }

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
    this.flushCoalesced()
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
    if (path === '/epochs') return Response.json(this.epochs())
    if (path === '/rotate') return Response.json(this.rotateEpoch())
    if (path === '/flush-coalesced') {
      this.flushCoalesced()
      return Response.json({ flushed: true })
    }
    if (path === '/pending') {
      this.flushCoalesced()
      if (this.gcMode === 'epoch-drop') {
        this._loadEpochIndex()
        return Response.json(this.sql.exec(
          'SELECT ns,branch FROM checkpoint WHERE published < ?', this._maxRow).toArray())
      }
      return Response.json(this.sql.exec(
        'SELECT ns,branch FROM checkpoint WHERE published < (SELECT max(row) FROM inbox)').toArray())
    }
    const data = await request.json()
    if (path === '/ingest') return Response.json(this.ctx.storage.transactionSync(() => this.append(data)))
    if (path === '/coalesce') {
      try { return Response.json(await this.enqueue(data)) }
      catch (err) { return Response.json({ error: err.message }, { status: 400 }) }
    }
    if (path === '/prune') {
      try { return Response.json(this.pruneArchived(data?.confirmedSeq ?? data)) }
      catch (err) { return Response.json({ error: err.message }, { status: 400 }) }
    }
    check(path === '/publish', 'unexpected packed route')
    try { return Response.json(await this.publish(data)) }
    catch (err) { return Response.json({ error: err.message }, { status: 500 }) }
  }
}
