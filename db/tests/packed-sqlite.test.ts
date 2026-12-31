/**
 * Comprehensive tests for PackedSQLiteAdapter, Columnar mode, and EpochEventStore
 * backed by real `node:sqlite` (DatabaseSync).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import {
  PackedSQLiteAdapter,
  createPackedSQLiteAdapter,
  createColumnarSQLiteAdapter,
  EpochEventStore,
  createEpochEventStore,
  type StorageMode,
  type KeyLayout,
} from '../storage/packed-sqlite'
import { packBlockKey } from '../storage/sqids-id'
import type { SqlStorage, SqlRunResult } from '../utils/types'

/**
 * Wrap real `node:sqlite` DatabaseSync into the Cloudflare DO SqlStorage interface
 * with exact SQL statement tracking and billed row/drop accounting.
 */
function createNodeSqlStorage(db: DatabaseSync): SqlStorage & {
  statements: string[]
  dropTableStatements: number
  resetLog(): void
  transactionSync<T>(fn: () => T): T
} {
  const statements: string[] = []
  let dropTableStatements = 0

  return {
    statements,
    get dropTableStatements() {
      return dropTableStatements
    },
    resetLog() {
      statements.length = 0
      dropTableStatements = 0
    },
    transactionSync<T>(fn: () => T): T {
      db.exec('BEGIN')
      try {
        const res = fn()
        db.exec('COMMIT')
        return res
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
    },
    exec(sql: string) {
      statements.push(sql)
      const drops = sql.match(/\bDROP\s+TABLE\b/gi)
      if (drops) dropTableStatements += drops.length
      db.exec(sql)
      return { results: [] }
    },
    prepare(sql: string) {
      const stmt = db.prepare(sql)
      return {
        bind(...values: unknown[]) {
          const normalized = values.map((v) =>
            v === undefined ? null : v instanceof Uint8Array ? v : (v as string | number | bigint | null)
          )
          return {
            first() {
              statements.push(sql)
              const row = stmt.get(...normalized) as Record<string, unknown> | undefined
              return row ? { ...row } : null
            },
            all() {
              statements.push(sql)
              const rows = stmt.all(...normalized) as Array<Record<string, unknown>>
              return { results: rows.map((r) => ({ ...r })) }
            },
            run(): SqlRunResult {
              statements.push(sql)
              const info = stmt.run(...normalized)
              return { meta: { changes: Number(info.changes) } }
            },
          }
        },
      }
    },
  }
}

describe('PackedSQLiteAdapter (real node:sqlite)', () => {
  let db: DatabaseSync
  let sql: ReturnType<typeof createNodeSqlStorage>

  beforeEach(() => {
    db = new DatabaseSync(':memory:')
    sql = createNodeSqlStorage(db)
  })

  afterEach(() => {
    db.close()
  })

  describe('storageMode defaults & clamping', () => {
    it('defaults to packed mode with 32 KB page size and clamps to [4 KB, 64 KB]', () => {
      const def = createPackedSQLiteAdapter(sql)
      expect(def.getMode('Users')).toBe('packed')
      expect(def.getPageSizeBytes()).toBe(32768)

      const tooBig = createPackedSQLiteAdapter(sql, { pageSizeBytes: 1024 * 1024 })
      expect(tooBig.getPageSizeBytes()).toBe(65536)

      const tooSmall = createPackedSQLiteAdapter(sql, { pageSizeBytes: 256 })
      expect(tooSmall.getPageSizeBytes()).toBe(4096)
    })

    it('supports per-collection storageMode overrides', async () => {
      const adapter = createPackedSQLiteAdapter(sql, {
        storageMode: 'packed',
        collectionModes: {
          Session: 'row',
          Metric: 'columnar',
        },
      })

      expect(adapter.getMode('User')).toBe('packed')
      expect(adapter.getMode('Session')).toBe('row')
      expect(adapter.getMode('Metric')).toBe('columnar')

      await adapter.putEntity('User', 'u1', { $id: 'u1', name: 'Alice' })
      await adapter.putEntity('Session', 's1', { $id: 's1', token: 'abc' })
      await adapter.putEntity('Metric', 'm1', { $id: 'm1', val: 42 })

      adapter.reloadCache()
      expect(await adapter.getEntity('User', 'u1')).toEqual({ $id: 'u1', name: 'Alice' })
      expect(await adapter.getEntity('Session', 's1')).toEqual({ $id: 's1', token: 'abc' })
      expect(await adapter.getEntity('Metric', 'm1')).toEqual({ $id: 'm1', val: 42 })
    })

    it('defaults to integer-pk for packed/columnar blob tables and WITHOUT ROWID for lookup tables (zero AUTOINCREMENT & zero secondary indexes)', async () => {
      const adapter = createPackedSQLiteAdapter(sql)
      expect(adapter.getKeyLayout()).toBe('integer-pk')
      await adapter.initialize()

      const tables = db
        .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as Array<{ name: string; sql: string }>
      const tableMap = new Map(tables.map((t) => [t.name, t.sql]))
      const indexes = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_autoindex_%'")
        .all() as Array<{ name: string }>

      expect(tables.length).toBe(5)
      // Small composite lookup tables remain WITHOUT ROWID
      expect(tableMap.get('row_entities')).toContain('WITHOUT ROWID')
      expect(tableMap.get('col_delta')).toContain('WITHOUT ROWID')
      // Large blob tables use plain `pk INTEGER PRIMARY KEY` (native overflow pages + FTS5 parity)
      for (const blobTable of ['packed_pages', 'col_blocks', 'col_data']) {
        const ddl = tableMap.get(blobTable)!
        expect(ddl).toContain('pk INTEGER PRIMARY KEY')
        expect(ddl).not.toContain('WITHOUT ROWID')
        expect(ddl).not.toMatch(/AUTOINCREMENT/i)
      }
      // Strictly zero sqlite_sequence table and zero secondary indexes
      expect(tableMap.has('sqlite_sequence')).toBe(false)
      expect(indexes).toHaveLength(0)
    })

    it('creates WITHOUT ROWID tables across all tables when keyLayout is without-rowid', async () => {
      const adapter = createPackedSQLiteAdapter(sql, { keyLayout: 'without-rowid' })
      expect(adapter.getKeyLayout()).toBe('without-rowid')
      await adapter.initialize()

      const tables = db
        .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as Array<{ name: string; sql: string }>
      const indexes = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_autoindex_%'")
        .all() as Array<{ name: string }>

      expect(tables.length).toBe(5)
      for (const t of tables) {
        expect(t.sql).toContain('WITHOUT ROWID')
      }
      expect(indexes).toHaveLength(0)
    })
  })

  describe.each<StorageMode>(['row', 'packed', 'columnar'])('CRUD & query parity in %s mode', (mode) => {
    it('supports put, get, update, delete, bulk ops, filter, sort, projection & cold reload', async () => {
      const adapter = createPackedSQLiteAdapter(sql, {
        storageMode: mode,
        pageSizeBytes: 8192,
        blockRows: 32,
      })

      const docs = new Map<string, Record<string, unknown>>()
      for (let i = 0; i < 80; i++) {
        const id = `doc-${String(i).padStart(4, '0')}`
        docs.set(id, {
          $id: id,
          category: i % 4 === 0 ? 'alpha' : i % 4 === 1 ? 'beta' : i % 4 === 2 ? 'gamma' : 'delta',
          score: i * 1.5,
          active: i % 2 === 0,
          notes: `item payload number ${i} ${'x'.repeat(80)}`,
        })
      }

      await adapter.putEntities('Items', docs)

      // Read-your-writes
      const one = await adapter.getEntity('Items', 'doc-0042')
      expect(one).toMatchObject({ $id: 'doc-0042', category: 'gamma', score: 63, active: true })

      // Update
      await adapter.putEntity('Items', 'doc-0042', {
        $id: 'doc-0042',
        category: 'gamma',
        score: 999,
        active: false,
        notes: 'updated',
      })
      expect(await adapter.getEntity('Items', 'doc-0042')).toMatchObject({ score: 999, active: false })

      // Delete
      await adapter.deleteEntity('Items', 'doc-0005')
      expect(await adapter.getEntity('Items', 'doc-0005')).toBeUndefined()

      // Cold reload (simulate DO hibernation)
      adapter.reloadCache()

      expect(await adapter.getEntity('Items', 'doc-0005')).toBeUndefined()
      expect(await adapter.getEntity('Items', 'doc-0042')).toMatchObject({ score: 999, active: false })
      expect(await adapter.countEntities('Items')).toBe(79)

      // Filtered + projected + ordered + paginated query
      const alphaTop = await adapter.queryEntities('Items', {
        where: { category: 'alpha' },
        filters: [{ field: 'score', op: 'gte', value: 60 }],
        select: ['$id', 'score'],
        orderBy: { field: 'score', direction: 'desc' },
        limit: 5,
      })
      expect(alphaTop).toHaveLength(5)
      expect(Object.keys(alphaTop[0]!).sort()).toEqual(['$id', 'score'])
      expect(Number(alphaTop[0]!['score'])).toBeGreaterThan(Number(alphaTop[1]!['score']))

      // Bulk delete + reload
      await adapter.deleteEntities('Items', ['doc-0000', 'doc-0001'])
      adapter.reloadCache()
      expect(await adapter.countEntities('Items')).toBe(77)
      expect(await adapter.getEntity('Items', 'doc-0000')).toBeUndefined()
    })
  })

  describe('packed mode range splitting & bounded reads', () => {
    it('splits pages cleanly <= pageSizeBytes and reads at most 1 page per point lookup', async () => {
      const adapter = createPackedSQLiteAdapter(sql, {
        storageMode: 'packed',
        pageSizeBytes: 16384, // 16 KB
        pageCacheMaxBytes: 0, // disable LRU to measure real SQLite cold reads
      })

      const batch = new Map<string, Record<string, unknown>>()
      for (let i = 0; i < 400; i++) {
        const id = `k-${String(i).padStart(5, '0')}`
        batch.set(id, { $id: id, payload: 'a'.repeat(180), idx: i })
      }
      await adapter.putEntities('Big', batch)

      const pageRows = db
        .prepare('SELECT page_id, min_key, max_key, byte_size, row_count FROM packed_pages WHERE collection = ? ORDER BY min_key ASC')
        .all('Big') as Array<{ page_id: string; min_key: string; max_key: string; byte_size: number; row_count: number }>

      expect(pageRows.length).toBeGreaterThan(3)
      // Every page respects <= 16 KB cap and strictly disjoint key ranges
      for (let i = 0; i < pageRows.length; i++) {
        expect(pageRows[i]!.byte_size).toBeLessThanOrEqual(16384)
        if (i > 0) {
          expect(pageRows[i]!.min_key > pageRows[i - 1]!.max_key).toBe(true)
        }
      }

      // Warm directory, cold page read
      adapter.resetTelemetry()
      const found = await adapter.getEntity('Big', 'k-00250')
      expect(found).toMatchObject({ $id: 'k-00250', idx: 250 })
      const tel = adapter.getTelemetry()
      expect(tel.rowsRead).toBe(1)
      expect(tel.bytesRead).toBeLessThanOrEqual(16384)

      // Missing key outside ranges: 0 payload reads
      adapter.resetTelemetry()
      expect(await adapter.getEntity('Big', 'z-missing')).toBeUndefined()
      expect(adapter.getTelemetry().rowsRead).toBe(0)
      expect(adapter.getTelemetry().bytesRead).toBe(0)

      // Out-of-order single inserts still split and maintain disjoint ranges
      await adapter.putEntity('Big', 'k-00000-a', { $id: 'k-00000-a', payload: 'b'.repeat(180), idx: -1 })
      adapter.reloadCache()
      expect(await adapter.getEntity('Big', 'k-00000-a')).toMatchObject({ idx: -1 })
      expect(await adapter.getEntity('Big', 'k-00250')).toMatchObject({ idx: 250 })
    })
  })

  describe('columnar mode zone-map pruning, column-only decode & encodings', () => {
    it('prunes non-matching blocks and only reads filter + projected columns', async () => {
      const adapter = createColumnarSQLiteAdapter(sql, { blockRows: 64 })

      // 4 blocks with disjoint ts ranges: [0..63], [1000..1063], [2000..2063], [3000..3063]
      const docs = new Map<string, Record<string, unknown>>()
      for (let b = 0; b < 4; b++) {
        for (let i = 0; i < 64; i++) {
          const id = `ev-${b}-${String(i).padStart(3, '0')}`
          docs.set(id, {
            $id: id,
            ts: b * 1000 + i,
            value: b * 100 + i * 0.5, // float64
            count: i, // int32
            ok: i % 3 !== 0, // bool
            region: i % 2 === 0 ? 'us-east' : 'eu-west', // dict
            heavyBlob: 'Z'.repeat(500), // unselected wide column
            nullableNum: i % 5 === 0 ? null : i,
          })
        }
      }
      await adapter.putEntities('Events', docs)

      // Verify typed/dictionary encodings were actually chosen
      const encodings = db
        .prepare("SELECT col_name, encoding FROM col_data WHERE collection = 'Events' AND block_id = 0")
        .all() as Array<{ col_name: string; encoding: string }>
      const encMap = new Map(encodings.map((r) => [r.col_name, r.encoding]))
      expect(encMap.get('count')).toBe('int32')
      expect(encMap.get('value')).toBe('float64')
      expect(encMap.get('ok')).toBe('bool')
      expect(encMap.get('region')).toBe('dict')
      expect(encMap.get('nullableNum')).toBe('int32')

      // Query only block 3 (ts >= 2900) projecting only `region` and `ts`
      adapter.reloadCache()
      adapter.resetTelemetry()
      const res = await adapter.queryEntities('Events', {
        filters: [{ field: 'ts', op: 'gte', value: 2900 }],
        select: ['ts', 'region'],
      })

      expect(res).toHaveLength(64)
      expect(Object.keys(res[0]!).sort()).toEqual(['region', 'ts'])

      const tel = adapter.getTelemetry()
      expect(tel.blocksPruned).toBe(3)
      expect(tel.blocksScanned).toBe(1)
      // Only `ts` and `region` should be read from col_data (NEVER heavyBlob!)
      expect(tel.columnsRead).toBe(2)

      // Verify nullable int32 round-trip fidelity
      const nullCheck = await adapter.queryEntities('Events', {
        filters: [
          { field: 'ts', op: 'gte', value: 0 },
          { field: 'ts', op: 'lt', value: 10 },
        ],
        select: ['ts', 'nullableNum'],
        orderBy: { field: 'ts', direction: 'asc' },
      })
      expect(nullCheck[0]!['nullableNum']).toBeNull()
      expect(nullCheck[1]!['nullableNum']).toBe(1)
      expect(nullCheck[5]!['nullableNum']).toBeNull()
    })

    it('supports incremental delta writes, deletes, flush compaction & reload', async () => {
      const adapter = createColumnarSQLiteAdapter(sql, { blockRows: 32 })
      await adapter.putEntity('Logs', 'l1', { $id: 'l1', msg: 'hello', level: 'info' })
      await adapter.putEntity('Logs', 'l2', { $id: 'l2', msg: 'warn', level: 'warn' })

      adapter.reloadCache()
      expect(await adapter.countEntities('Logs')).toBe(2)

      const flushed = await adapter.flushColumnar('Logs')
      expect(flushed).toEqual({ blocksWritten: 1, rowsFlushed: 2 })

      // Delete compacted item and re-create it
      await adapter.deleteEntity('Logs', 'l1')
      adapter.reloadCache()
      expect(await adapter.getEntity('Logs', 'l1')).toBeUndefined()
      expect(await adapter.countEntities('Logs')).toBe(1)

      await adapter.putEntity('Logs', 'l1', { $id: 'l1', msg: 'reborn', level: 'debug' })
      adapter.reloadCache()
      expect(await adapter.getEntity('Logs', 'l1')).toMatchObject({ msg: 'reborn', level: 'debug' })
    })
  })

  describe('StorageAdapter KV interface parity', () => {
    it('supports get/put/putMany/has/list/deleteMany/count/clear', async () => {
      const adapter = createPackedSQLiteAdapter(sql, { storageMode: 'packed' })
      await adapter.put('user:1', { name: 'Alice' })
      await adapter.putMany(new Map([['user:2', { name: 'Bob' }], ['order:1', { total: 50 }]]))

      expect(await adapter.has('user:1')).toBe(true)
      expect(await adapter.has('user:99')).toBe(false)
      expect(await adapter.count('user:')).toBe(2)

      const listed = await adapter.list({ prefix: 'user:' })
      expect(listed.entries.size).toBe(2)
      expect(listed.hasMore).toBe(false)

      await adapter.deleteMany(['user:1', 'order:1'])
      expect(await adapter.count()).toBe(1)

      await adapter.clear()
      expect(await adapter.count()).toBe(0)
    })
  })

  describe('EpochEventStore (epoch-drop DROP TABLE vs ring GC)', () => {
    it('epoch-drop rotates into WITHOUT ROWID epoch tables and reclaims via DROP TABLE with 0 billed rows', async () => {
      const store = createEpochEventStore(sql, {
        gcMode: 'epoch-drop',
        epochMaxRows: 100,
        maxEpochs: 2,
      })

      const base = 1_700_000_000_000
      const batch = Array.from({ length: 450 }, (_, i) => ({
        type: i % 2 === 0 ? 'click' : 'view',
        payload: { seq: i },
        $timestamp: base + i * 1000,
      }))
      await store.emitBatch(batch)

      expect(store.getEpochs()).toHaveLength(5) // 4 sealed (100 each) + 1 active (50)
      expect(await store.count()).toBe(450)

      // Cold reload preserves epoch state and exact active count
      await store.reload()
      expect(store.getEpochs()).toHaveLength(5)
      expect(await store.count()).toBe(450)

      // Cleanup drops oldest 3 sealed epochs via DROP TABLE -> 0 billed rows for dropped events!
      sql.resetLog()
      const cleanup = await store.cleanup()
      expect(cleanup.gcMode).toBe('epoch-drop')
      expect(cleanup.droppedEpochs).toBe(3)
      expect(cleanup.droppedEvents).toBe(300)
      expect(cleanup.dropTableBilledRows).toBe(0)
      expect(cleanup.deleteBilledRows).toBe(0)
      expect(cleanup.metadataRowsWritten).toBe(3)
      expect(sql.dropTableStatements).toBe(3)

      expect(await store.count()).toBe(150)

      // Verify dropped tables are truly gone from sqlite_master
      const remainingTables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'evt_e%'")
        .all() as Array<{ name: string }>
      expect(remainingTables).toHaveLength(2)

      // Age-based pruning also uses DROP TABLE
      const ageCleanup = await store.cleanup({
        maxEpochs: 100,
        maxAgeMs: 10_000,
        now: base + 500_000,
      })
      expect(ageCleanup.droppedEpochs).toBe(1)
      expect(ageCleanup.droppedEvents).toBe(100)
      expect(ageCleanup.dropTableBilledRows).toBe(0)
      expect(await store.count()).toBe(50)
    })

    it('ring mode bounds storage in-place with 0 DELETEs and survives cold reload', async () => {
      const store = new EpochEventStore(sql, {
        gcMode: 'ring',
        ringCapacity: 100,
      })

      const batch = Array.from({ length: 250 }, (_, i) => ({
        type: 'tick',
        payload: { i },
        $timestamp: 1000 + i,
      }))
      await store.emitBatch(batch)

      expect(await store.count()).toBe(100)

      // Reload recovers write cursor via MAX(seq) with zero metadata table writes
      await store.reload()
      await store.emit({ type: 'tick', payload: { i: 250 }, $timestamp: 1250 })
      expect(await store.count()).toBe(100)

      const newest = await store.query({ limit: 5 })
      expect(newest[0]!.payload).toEqual({ i: 250 })

      const cleanup = await store.cleanup()
      expect(cleanup.gcMode).toBe('ring')
      expect(cleanup.deleteBilledRows).toBe(0)
      expect(cleanup.dropTableBilledRows).toBe(0)
    })

    it('epoch-drop integer-pk mode seeds lastPk from MAX(pk) with zero AUTOINCREMENT / sqlite_sequence', async () => {
      const store = createEpochEventStore(sql, {
        gcMode: 'epoch-drop',
        keyLayout: 'integer-pk',
        epochMaxRows: 50,
        maxEpochs: 3,
      })

      await store.emitBatch(
        Array.from({ length: 20 }, (_, i) => ({
          type: 'log',
          payload: { n: i },
          $timestamp: 1000 + i,
        }))
      )

      const ddlRow = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'evt_e1'")
        .get() as { sql: string }
      expect(ddlRow.sql).toContain('pk INTEGER PRIMARY KEY')
      expect(ddlRow.sql).not.toContain('WITHOUT ROWID')
      expect(ddlRow.sql).not.toMatch(/AUTOINCREMENT/i)

      const seqTable = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'")
        .get()
      expect(seqTable).toBeUndefined()

      // Cold reload seeds lastPk from MAX(pk) so next insert gets pk = 21
      await store.reload()
      await store.emit({ type: 'log', payload: { n: 20 }, $timestamp: 1020 })
      const maxPkRow = db.prepare('SELECT MAX(pk) AS max_pk, COUNT(*) AS cnt FROM evt_e1').get() as {
        max_pk: number
        cnt: number
      }
      expect(maxPkRow.cnt).toBe(21)
      expect(maxPkRow.max_pk).toBe(21)
    })
  })

  describe.each<KeyLayout>(['integer-pk', 'without-rowid'])('keyLayout parity: %s', (keyLayout) => {
    it('supports packed & columnar CRUD, O(1) getBySeq, and never uses sqlite_sequence', async () => {
      const adapter = createPackedSQLiteAdapter(sql, {
        storageMode: 'packed',
        keyLayout,
        collectionModes: { Events: 'columnar' },
        collectionTypeIds: { Events: 7 },
        pageSizeBytes: 8192,
        blockRows: 64,
        blockShift: 6,
      })

      // Packed writes & deletes (verify ID monotonicity in integer-pk)
      const docs = new Map<string, Record<string, unknown>>()
      for (let i = 0; i < 120; i++) {
        const id = `doc-${String(i).padStart(4, '0')}`
        docs.set(id, { $id: id, text: 'payload '.repeat(25), idx: i })
      }
      await adapter.putEntities('Docs', docs)

      if (keyLayout === 'integer-pk') {
        const firstPk = db.prepare('SELECT MAX(pk) AS m FROM packed_pages').get() as { m: number }
        expect(firstPk.m).toBeGreaterThan(0)
        // Delete one full page via deleteEntities and confirm new split page does not reuse pk while warm
        const p0 = db.prepare('SELECT pk, min_key, max_key FROM packed_pages ORDER BY pk ASC LIMIT 1').get() as {
          pk: number
          min_key: string
          max_key: string
        }
        const toDel: string[] = []
        for (let i = 0; i < 120; i++) {
          const id = `doc-${String(i).padStart(4, '0')}`
          if (id >= p0.min_key && id <= p0.max_key) toDel.push(id)
        }
        await adapter.deleteEntities('Docs', toDel)
        await adapter.putEntity('Docs', 'z-brand-new-page', { $id: 'z-brand-new-page', text: 'x'.repeat(9000), idx: 999 })
        const afterPk = db.prepare('SELECT MAX(pk) AS m FROM packed_pages').get() as { m: number }
        expect(afterPk.m).toBeGreaterThan(firstPk.m)
      }

      // Columnar append-only blocks (256 rows = 4 blocks of 64 rows, blockId 0..3)
      const events = new Map<string, Record<string, unknown>>()
      for (let i = 0; i < 256; i++) {
        const id = `e-${String(i).padStart(4, '0')}`
        events.set(id, { $id: id, seq: i, kind: i % 2 === 0 ? 'a' : 'b', val: i * 10 })
      }
      await adapter.putEntities('Events', events)

      // Cold wake then O(1) direct block seek with ZERO directory lookup rows
      adapter.reloadCache()
      adapter.resetTelemetry()
      sql.resetLog()
      const hit = await adapter.getBySeq('Events', 195, { select: ['$id', 'seq', 'val'] })
      expect(hit).toEqual({ $id: 'e-0195', seq: 195, val: 1950 })
      expect(adapter.getTelemetry().blocksScanned).toBe(1)
      // Confirm 1 block row + 3 column rows = 4 rows read (0 directory scan!)
      expect(adapter.getTelemetry().rowsRead).toBe(4)

      if (keyLayout === 'integer-pk') {
        const expectedBlockPk = packBlockKey(7, 195, 6)
        const blockRow = db.prepare('SELECT block_id FROM col_blocks WHERE pk = ?').get(expectedBlockPk) as {
          block_id: number
        }
        expect(blockRow.block_id).toBe(3)
        expect(sql.statements.some((s) => s.includes('WHERE pk = ?'))).toBe(true)
      }

      // Out-of-range seq returns undefined cleanly
      expect(await adapter.getBySeq('Events', 999)).toBeUndefined()

      // Never creates sqlite_sequence
      const seqTable = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'")
        .get()
      expect(seqTable).toBeUndefined()
    })
  })

  describe('native external-content FTS5 compatibility', () => {
    it('indexes packed_pages via content_rowid="pk" with zero duplicated content storage', async () => {
      const adapter = createPackedSQLiteAdapter(sql, {
        storageMode: 'packed',
        keyLayout: 'integer-pk',
        pageSizeBytes: 32768,
      })

      await adapter.putEntities(
        'Articles',
        new Map([
          ['a1', { $id: 'a1', title: 'SQLite rowid overflow pages', body: 'fast binary blobs without secondary index' }],
          ['a2', { $id: 'a2', title: 'Canonical Sqids identifiers', body: 'vowel-free alphabet base62 encoding' }],
        ])
      )
      await adapter.putEntity('Other', 'b1', {
        $id: 'b1',
        title: 'Columnar zone map pruning',
        body: 'skip irrelevant blocks using min max stats',
      })

      db.exec(`
        CREATE VIRTUAL TABLE packed_fts USING fts5(
          payload,
          content='packed_pages',
          content_rowid='pk'
        );
        INSERT INTO packed_fts(packed_fts) VALUES('rebuild');
      `)

      const matches = db
        .prepare(
          `SELECT p.pk, p.collection
           FROM packed_fts f
           JOIN packed_pages p ON p.pk = f.rowid
           WHERE packed_fts MATCH 'Sqids'`
        )
        .all() as Array<{ pk: number; collection: string }>

      expect(matches).toHaveLength(1)
      expect(matches[0]!.collection).toBe('Articles')

      const miss = db
        .prepare(`SELECT rowid FROM packed_fts WHERE packed_fts MATCH 'nonexistenttokenxyz'`)
        .all()
      expect(miss).toHaveLength(0)
    })
  })
})
