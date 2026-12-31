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
} from '../storage/packed-sqlite'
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

    it('creates WITHOUT ROWID tables with zero secondary indexes', async () => {
      const adapter = createPackedSQLiteAdapter(sql)
      await adapter.initialize()

      const tables = db
        .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as Array<{ name: string; sql: string }>
      const indexes = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_autoindex_%'")
        .all() as Array<{ name: string }>

      expect(tables.length).toBeGreaterThanOrEqual(5)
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
        .prepare("SELECT col_name, encoding FROM col_data WHERE collection = 'Events' AND block_id = 1")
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
  })
})
