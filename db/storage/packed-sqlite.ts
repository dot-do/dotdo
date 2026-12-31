/**
 * Packed & Columnar SQLite Storage Adapter + Epoch Event Store
 *
 * Designed around Cloudflare Durable Object SQLite billing:
 * - $1.00 / 1M rows written vs $0.001 / 1M rows read (1,000x ratio)
 * - 1 B to 8 MiB row payload bills identically as 1 row
 * - TEXT PRIMARY KEY without WITHOUT ROWID bills 2x per write
 * - Every secondary index adds +1 billed write per mutation
 * - DELETE bills 1 + N_idx per row; DROP TABLE bills 0 rows
 *
 * Three explicit storage modes (with per-collection override):
 * - 'row':      Lean WITHOUT ROWID table, zero redundant indexes
 * - 'packed':   16-64 KB range-split page store (default 32 KB, cap 64 KB)
 *               with lazy per-collection directory cache & optional bounded LRU
 * - 'columnar': Column-shredded block store (default blockRows=256) with
 *               min/max zone maps, late materialization, column-only decode,
 *               typed numeric arrays, and dictionary string encoding
 *
 * Plus EpochEventStore supporting:
 * - 'epoch-drop' (default): epoch-partitioned WITHOUT ROWID tables rotated &
 *   reclaimed via DROP TABLE (0 billed SQLite rows for dropped event data)
 * - 'ring': fixed-capacity overwrite ring buffer (1 write/event, 0 DELETEs)
 *
 * Zero external dependencies. Works identically in Cloudflare Workers DOs
 * and Node.js (`node:sqlite`).
 *
 * @module db/storage/packed-sqlite
 */

import type { SqlStorage, SqlRunResult, JsonValue, StorableData, Thing, Event, EventInput, EventQueryOptions } from '../utils/types'
import type { EventId } from '../utils/branded-types'
import type { StorageAdapter, ListOptions, ListResult } from './storage'
import { generateEventId } from '../utils/id.js'
import {
  DEFAULT_BLOCK_SHIFT,
  MAX_TYPE_ID,
  blockSlotIndex,
  packBlockKey,
  packTypeSeq,
  packTypeSeqRange,
} from './sqids-id.js'

// ============================================================================
// Public Types
// ============================================================================

export type StorageMode = 'row' | 'packed' | 'columnar'

export type KeyLayout = 'integer-pk' | 'without-rowid'

export type EventGCMode = 'epoch-drop' | 'ring'

export type FilterOp = 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'in'

export interface ColumnFilter {
  field: string
  op: FilterOp
  value: unknown
}

export interface CollectionQueryOptions {
  /** Simple equality filters (merged with `filters`) */
  where?: Record<string, unknown>
  /** Comparison / range / membership filters (used for zone-map pruning) */
  filters?: ColumnFilter[]
  /** Projected columns (columnar mode only reads & decodes these + filter cols) */
  select?: string[]
  /** Sort field and direction */
  orderBy?: { field: string; direction?: 'asc' | 'desc' }
  /** Max rows to return */
  limit?: number
  /** Rows to skip */
  offset?: number
}

export interface StorageTelemetry {
  rowsWritten: number
  rowsRead: number
  bytesWritten: number
  bytesRead: number
  blocksScanned: number
  blocksPruned: number
  columnsRead: number
  pageSplits: number
  cacheHits: number
  cacheMisses: number
  dropTableCount: number
  dropTableRowsReclaimed: number
}

export interface PackedSQLiteAdapterOptions {
  /**
   * Default storage mode for collections
   * @default 'packed'
   */
  storageMode?: StorageMode

  /**
   * Per-collection storage mode overrides (e.g. { Event: 'columnar', Session: 'row' })
   */
  collectionModes?: Record<string, StorageMode>

  /**
   * Target max byte size for each packed page (clamped to [4096, 65536] bytes
   * so OLTP point lookups never read multi-hundred-KB frames).
   * @default 32768
   */
  pageSizeBytes?: number

  /**
   * Target row count per columnar block.
   * @default 256
   */
  blockRows?: number

  /**
   * Bit shift for O(1) arithmetic columnar block addressing (`2**blockShift` rows/block).
   * Defaults to `Math.log2(blockRows)` when `blockRows` is a power of 2, else 8 (256).
   */
  blockShift?: number

  /**
   * Primary-key layout for packed & columnar blob tables (`packed_pages`, `col_blocks`, `col_data`).
   * - `'integer-pk'` (default): plain `pk INTEGER PRIMARY KEY` (rowid alias, zero AUTOINCREMENT /
   *   `sqlite_sequence`, 1x billed write, native overflow pages for 32-64 KB blobs, FTS5 compatible).
   * - `'without-rowid'`: composite text/int `PRIMARY KEY (...) WITHOUT ROWID`.
   *
   * Small composite lookup tables (`row_entities`, `col_delta`) always stay `WITHOUT ROWID`
   * when `withoutRowId !== false`.
   * @default 'integer-pk'
   */
  keyLayout?: KeyLayout

  /**
   * Optional explicit numeric typeId mapping (0..131071) per collection for
   * deterministic `packTypeSeq` / `packBlockKey` addressing.
   */
  collectionTypeIds?: Record<string, number>

  /**
   * Use WITHOUT ROWID for small composite lookup tables (`row_entities`, `col_delta`)
   * and when `keyLayout === 'without-rowid'`.
   * @default true
   */
  withoutRowId?: boolean

  /**
   * Max bytes held in the in-memory packed page LRU cache (0 disables).
   * Kept small so peak heap stays well below 32 MB.
   * @default 524288 (512 KB)
   */
  pageCacheMaxBytes?: number

  /**
   * Optional table name prefix (validated against SQL identifier regex).
   * @default ''
   */
  tablePrefix?: string

  /**
   * Optional GC mode hint for companion EpochEventStore.
   * @default 'epoch-drop'
   */
  gcMode?: EventGCMode
}

export interface EpochEventStoreOptions {
  /**
   * Retention GC mode:
   * - 'epoch-drop' (default): rotate into epoch tables, DROP TABLE on expiry (0 billed rows)
   * - 'ring': fixed-slot overwrite ring buffer (1 write/event, 0 DELETEs)
   * @default 'epoch-drop'
   */
  gcMode?: EventGCMode

  /**
   * Optional table name prefix.
   * @default ''
   */
  tablePrefix?: string

  /**
   * Rows per epoch before automatic rotation (epoch-drop mode).
   * @default 1000
   */
  epochMaxRows?: number

  /**
   * Maximum number of epochs to retain (epoch-drop mode).
   * @default 4
   */
  maxEpochs?: number

  /**
   * Maximum age in milliseconds for retained epochs (epoch-drop mode).
   */
  maxAgeMs?: number

  /**
   * Maximum events in ring buffer (ring mode).
   * @default 4096
   */
  ringCapacity?: number

  /**
   * Primary-key layout for epoch-drop event tables.
   * - `'without-rowid'` (default): `id TEXT PRIMARY KEY WITHOUT ROWID`
   * - `'integer-pk'`: `pk INTEGER PRIMARY KEY` (no AUTOINCREMENT, seeded from MAX(pk))
   * @default 'without-rowid'
   */
  keyLayout?: KeyLayout
}

export interface EpochCleanupResult {
  gcMode: EventGCMode
  droppedEpochs: number
  droppedEvents: number
  /** Always 0 for DROP TABLE and ring modes */
  dropTableBilledRows: number
  /** Metadata rows updated in event_epochs (1 per dropped epoch) */
  metadataRowsWritten: number
  /** Always 0 for epoch-drop / ring (contrasted with row-by-row DELETE) */
  deleteBilledRows: number
}

// ============================================================================
// Constants & Helpers
// ============================================================================

const VALID_PREFIX = /^[a-zA-Z0-9_]*$/
const MIN_PAGE_SIZE_BYTES = 4096
const MAX_PAGE_SIZE_BYTES = 65536
const DEFAULT_PAGE_SIZE_BYTES = 32768
const DEFAULT_BLOCK_ROWS = 256
const DEFAULT_PAGE_CACHE_MAX_BYTES = 512 * 1024 // 512 KB
const DEFAULT_COLLECTION = 'default'
const TEXT_ENCODER = new TextEncoder()
const TEXT_DECODER = new TextDecoder()

function validatePrefix(prefix: string): string {
  if (!VALID_PREFIX.test(prefix) || prefix.length > 64) {
    throw new Error(`Invalid table prefix: "${prefix}"`)
  }
  return prefix
}

function clampPageSize(bytes: number | undefined): number {
  const raw = bytes ?? DEFAULT_PAGE_SIZE_BYTES
  return Math.max(MIN_PAGE_SIZE_BYTES, Math.min(MAX_PAGE_SIZE_BYTES, Math.floor(raw)))
}

/** Fast zero-allocation UTF-8 byte length calculation */
function utf8ByteLength(str: string): number {
  let bytes = 0
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i)
    if (code < 0x80) {
      bytes += 1
    } else if (code < 0x800) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4
      i++ // skip surrogate pair
    } else {
      bytes += 3
    }
  }
  return bytes
}

function runSyncIfAvailable<T>(sql: SqlStorage, fn: () => T): T {
  const sqlWithTx = sql as SqlStorage & { transactionSync?: <R>(cb: () => R) => R }
  if (typeof sqlWithTx.transactionSync === 'function') {
    return sqlWithTx.transactionSync(fn)
  }
  return fn()
}

function createEmptyTelemetry(): StorageTelemetry {
  return {
    rowsWritten: 0,
    rowsRead: 0,
    bytesWritten: 0,
    bytesRead: 0,
    blocksScanned: 0,
    blocksPruned: 0,
    columnsRead: 0,
    pageSplits: 0,
    cacheHits: 0,
    cacheMisses: 0,
    dropTableCount: 0,
    dropTableRowsReclaimed: 0,
  }
}

/**
 * Derive exclusive upper bound string for prefix B-tree range scan.
 */
function prefixUpperBound(prefix: string): string | null {
  for (let i = prefix.length - 1; i >= 0; i--) {
    const code = prefix.charCodeAt(i)
    if (code < 0xffff) {
      return prefix.slice(0, i) + String.fromCharCode(code + 1)
    }
  }
  return null
}

/**
 * Compare two SQLite/JS primitive values for filtering/sorting.
 */
function compareValues(a: unknown, b: unknown): number {
  if (a === b) return 0
  if (a === null || a === undefined) return -1
  if (b === null || b === undefined) return 1
  if (typeof a === 'number' && typeof b === 'number') return a - b
  if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b)
  const sa = String(a)
  const sb = String(b)
  return sa < sb ? -1 : sa > sb ? 1 : 0
}

function normalizeFilters(options: CollectionQueryOptions): ColumnFilter[] {
  const filters: ColumnFilter[] = []
  if (options.where) {
    for (const [field, value] of Object.entries(options.where)) {
      filters.push({ field, op: 'eq', value })
    }
  }
  if (options.filters) {
    for (const f of options.filters) {
      filters.push(f)
    }
  }
  return filters
}

function matchesFilter(val: unknown, filter: ColumnFilter): boolean {
  switch (filter.op) {
    case 'eq':
      return val === filter.value
    case 'neq':
      return val !== filter.value
    case 'gt':
      return val !== null && val !== undefined && compareValues(val, filter.value) > 0
    case 'gte':
      return val !== null && val !== undefined && compareValues(val, filter.value) >= 0
    case 'lt':
      return val !== null && val !== undefined && compareValues(val, filter.value) < 0
    case 'lte':
      return val !== null && val !== undefined && compareValues(val, filter.value) <= 0
    case 'in':
      return Array.isArray(filter.value) && filter.value.includes(val)
  }
}

function matchesAllFilters(doc: Record<string, unknown>, filters: ColumnFilter[]): boolean {
  for (let i = 0; i < filters.length; i++) {
    const f = filters[i]!
    if (!matchesFilter(doc[f.field], f)) return false
  }
  return true
}

function projectDoc(
  doc: Record<string, unknown>,
  select: string[] | undefined
): Record<string, unknown> {
  if (!select || select.length === 0) return doc
  const out: Record<string, unknown> = {}
  for (let i = 0; i < select.length; i++) {
    const key = select[i]!
    if (key in doc) out[key] = doc[key]
  }
  return out
}

function sortAndSlice<T extends Record<string, unknown>>(
  rows: T[],
  options: CollectionQueryOptions
): T[] {
  if (options.orderBy) {
    const { field, direction = 'asc' } = options.orderBy
    const mult = direction === 'desc' ? -1 : 1
    rows.sort((a, b) => compareValues(a[field], b[field]) * mult)
  }
  const offset = options.offset ?? 0
  if (options.limit !== undefined) {
    return rows.slice(offset, offset + options.limit)
  }
  return offset > 0 ? rows.slice(offset) : rows
}

/**
 * Copy a BLOB value returned by SQLite into an aligned standalone Uint8Array.
 */
function toUint8Array(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) {
    const copy = new Uint8Array(value.byteLength)
    copy.set(value)
    return copy
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value.slice(0))
  }
  if (ArrayBuffer.isView(value)) {
    const view = new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    const copy = new Uint8Array(view.byteLength)
    copy.set(view)
    return copy
  }
  if (typeof value === 'string') {
    return TEXT_ENCODER.encode(value)
  }
  throw new TypeError('Unsupported BLOB column value type')
}

// ============================================================================
// Columnar Encoding & Zone Maps (dependency-free, inspired by Vortex)
// ============================================================================

type ColumnEncoding = 'int32' | 'float64' | 'bool' | 'dict' | 'json'

interface ZoneMapEntry {
  type: 'number' | 'string' | 'boolean' | 'mixed' | 'null'
  min: number | string | boolean | null
  max: number | string | boolean | null
  nullCount: number
  distinctCount?: number
}

interface EncodedColumn {
  encoding: ColumnEncoding
  data: Uint8Array
  zoneMap: ZoneMapEntry
}

function buildNullBitmap(values: unknown[]): Uint8Array {
  const byteLen = Math.ceil(values.length / 8)
  const bitmap = new Uint8Array(byteLen)
  for (let i = 0; i < values.length; i++) {
    if (values[i] !== null && values[i] !== undefined) {
      bitmap[i >> 3]! |= 1 << (i & 7)
    }
  }
  return bitmap
}

function isValidInBitmap(bitmap: Uint8Array, idx: number): boolean {
  return (bitmap[idx >> 3]! & (1 << (idx & 7))) !== 0
}

function encodeColumn(values: unknown[]): EncodedColumn {
  const n = values.length
  let nullCount = 0
  let allNumbers = true
  let allInt32 = true
  let allStrings = true
  let allBooleans = true
  let minNum = Infinity
  let maxNum = -Infinity
  let minStr: string | null = null
  let maxStr: string | null = null
  let minBool: boolean | null = null
  let maxBool: boolean | null = null

  for (let i = 0; i < n; i++) {
    const v = values[i]
    if (v === null || v === undefined) {
      nullCount++
      continue
    }
    if (typeof v === 'number' && Number.isFinite(v)) {
      allStrings = false
      allBooleans = false
      if (v < minNum) minNum = v
      if (v > maxNum) maxNum = v
      if (!Number.isInteger(v) || v < -2147483648 || v > 2147483647) {
        allInt32 = false
      }
    } else if (typeof v === 'string') {
      allNumbers = false
      allInt32 = false
      allBooleans = false
      if (minStr === null || v < minStr) minStr = v
      if (maxStr === null || v > maxStr) maxStr = v
    } else if (typeof v === 'boolean') {
      allNumbers = false
      allInt32 = false
      allStrings = false
      if (minBool === null || (!v && minBool)) minBool = v
      if (maxBool === null || (v && !maxBool)) maxBool = v
    } else {
      allNumbers = false
      allInt32 = false
      allStrings = false
      allBooleans = false
    }
  }

  // All-null column
  if (nullCount === n) {
    return {
      encoding: 'json',
      data: TEXT_ENCODER.encode(JSON.stringify(new Array(n).fill(null))),
      zoneMap: { type: 'null', min: null, max: null, nullCount },
    }
  }

  const hasNulls = nullCount > 0

  // Numeric typed array encoding (int32 or float64)
  if (allNumbers) {
    const bitmap = hasNulls ? buildNullBitmap(values) : null
    const headerSize = 5 + (bitmap ? bitmap.byteLength : 0) // [u8 flags][u32 count][bitmap?]
    if (allInt32) {
      const alignedHeader = Math.ceil(headerSize / 4) * 4
      const buf = new ArrayBuffer(alignedHeader + n * 4)
      const view = new DataView(buf)
      view.setUint8(0, hasNulls ? 1 : 0)
      view.setUint32(1, n, true)
      if (bitmap) new Uint8Array(buf, 5, bitmap.byteLength).set(bitmap)
      const arr = new Int32Array(buf, alignedHeader, n)
      for (let i = 0; i < n; i++) {
        const v = values[i]
        arr[i] = typeof v === 'number' ? v : 0
      }
      return {
        encoding: 'int32',
        data: new Uint8Array(buf),
        zoneMap: { type: 'number', min: minNum, max: maxNum, nullCount },
      }
    } else {
      const alignedHeader = Math.ceil(headerSize / 8) * 8
      const buf = new ArrayBuffer(alignedHeader + n * 8)
      const view = new DataView(buf)
      view.setUint8(0, hasNulls ? 1 : 0)
      view.setUint32(1, n, true)
      if (bitmap) new Uint8Array(buf, 5, bitmap.byteLength).set(bitmap)
      const arr = new Float64Array(buf, alignedHeader, n)
      for (let i = 0; i < n; i++) {
        const v = values[i]
        arr[i] = typeof v === 'number' ? v : 0
      }
      return {
        encoding: 'float64',
        data: new Uint8Array(buf),
        zoneMap: { type: 'number', min: minNum, max: maxNum, nullCount },
      }
    }
  }

  // Boolean byte-packed encoding (0=null, 1=false, 2=true)
  if (allBooleans) {
    const out = new Uint8Array(4 + n)
    new DataView(out.buffer).setUint32(0, n, true)
    for (let i = 0; i < n; i++) {
      const v = values[i]
      out[4 + i] = v === null || v === undefined ? 0 : v ? 2 : 1
    }
    return {
      encoding: 'bool',
      data: out,
      zoneMap: { type: 'boolean', min: minBool, max: maxBool, nullCount },
    }
  }

  // Dictionary encoding for low-cardinality strings
  if (allStrings) {
    const dictMap = new Map<string, number>()
    const dict: string[] = []
    let dictTooLarge = false
    const threshold = Math.max(16, Math.floor(n * 0.5))

    for (let i = 0; i < n; i++) {
      const v = values[i]
      if (typeof v !== 'string') continue
      if (!dictMap.has(v)) {
        dictMap.set(v, dict.length + 1) // 0 reserved for null
        dict.push(v)
        if (dict.length > threshold && dict.length > 64) {
          dictTooLarge = true
          break
        }
      }
    }

    if (!dictTooLarge && dict.length <= 65534) {
      const dictBytes = TEXT_ENCODER.encode(JSON.stringify(dict))
      const codeWidth = dict.length <= 254 ? 1 : 2
      const codesOffset = Math.ceil((9 + dictBytes.byteLength) / codeWidth) * codeWidth
      const buf = new ArrayBuffer(codesOffset + n * codeWidth)
      const view = new DataView(buf)
      view.setUint32(0, n, true)
      view.setUint32(4, dictBytes.byteLength, true)
      view.setUint8(8, codeWidth)
      new Uint8Array(buf, 9, dictBytes.byteLength).set(dictBytes)

      if (codeWidth === 1) {
        const codes = new Uint8Array(buf, codesOffset, n)
        for (let i = 0; i < n; i++) {
          const v = values[i]
          codes[i] = typeof v === 'string' ? dictMap.get(v)! : 0
        }
      } else {
        const codes = new Uint16Array(buf, codesOffset, n)
        for (let i = 0; i < n; i++) {
          const v = values[i]
          codes[i] = typeof v === 'string' ? dictMap.get(v)! : 0
        }
      }

      return {
        encoding: 'dict',
        data: new Uint8Array(buf),
        zoneMap: {
          type: 'string',
          min: minStr,
          max: maxStr,
          nullCount,
          distinctCount: dict.length,
        },
      }
    }

    return {
      encoding: 'json',
      data: TEXT_ENCODER.encode(JSON.stringify(values.map((v) => (v === undefined ? null : v)))),
      zoneMap: { type: 'string', min: minStr, max: maxStr, nullCount },
    }
  }

  // Fallback: JSON array encoding for mixed/nested columns
  return {
    encoding: 'json',
    data: TEXT_ENCODER.encode(JSON.stringify(values.map((v) => (v === undefined ? null : v)))),
    zoneMap: { type: 'mixed', min: null, max: null, nullCount },
  }
}

function decodeColumn(encoding: ColumnEncoding, raw: Uint8Array): unknown[] {
  switch (encoding) {
    case 'int32': {
      const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
      const hasNulls = view.getUint8(0) === 1
      const n = view.getUint32(1, true)
      const bitmapLen = hasNulls ? Math.ceil(n / 8) : 0
      const bitmap = hasNulls ? raw.subarray(5, 5 + bitmapLen) : null
      const alignedHeader = Math.ceil((5 + bitmapLen) / 4) * 4
      const arr = new Int32Array(raw.buffer, raw.byteOffset + alignedHeader, n)
      const out = new Array<unknown>(n)
      for (let i = 0; i < n; i++) {
        out[i] = bitmap && !isValidInBitmap(bitmap, i) ? null : arr[i]
      }
      return out
    }
    case 'float64': {
      const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
      const hasNulls = view.getUint8(0) === 1
      const n = view.getUint32(1, true)
      const bitmapLen = hasNulls ? Math.ceil(n / 8) : 0
      const bitmap = hasNulls ? raw.subarray(5, 5 + bitmapLen) : null
      const alignedHeader = Math.ceil((5 + bitmapLen) / 8) * 8
      const arr = new Float64Array(raw.buffer, raw.byteOffset + alignedHeader, n)
      const out = new Array<unknown>(n)
      for (let i = 0; i < n; i++) {
        out[i] = bitmap && !isValidInBitmap(bitmap, i) ? null : arr[i]
      }
      return out
    }
    case 'bool': {
      const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
      const n = view.getUint32(0, true)
      const out = new Array<unknown>(n)
      for (let i = 0; i < n; i++) {
        const b = raw[4 + i]
        out[i] = b === 0 ? null : b === 2
      }
      return out
    }
    case 'dict': {
      const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
      const n = view.getUint32(0, true)
      const dictLen = view.getUint32(4, true)
      const codeWidth = view.getUint8(8)
      const dict = JSON.parse(TEXT_DECODER.decode(raw.subarray(9, 9 + dictLen))) as string[]
      const codesOffset = Math.ceil((9 + dictLen) / codeWidth) * codeWidth
      const out = new Array<unknown>(n)
      if (codeWidth === 1) {
        const codes = new Uint8Array(raw.buffer, raw.byteOffset + codesOffset, n)
        for (let i = 0; i < n; i++) {
          const c = codes[i]!
          out[i] = c === 0 ? null : dict[c - 1]
        }
      } else {
        const codes = new Uint16Array(raw.buffer, raw.byteOffset + codesOffset, n)
        for (let i = 0; i < n; i++) {
          const c = codes[i]!
          out[i] = c === 0 ? null : dict[c - 1]
        }
      }
      return out
    }
    case 'json': {
      return JSON.parse(TEXT_DECODER.decode(raw)) as unknown[]
    }
  }
}

/**
 * Evaluate whether a columnar block can be pruned solely using its zone map.
 * Returns true if NO row in the block can possibly match the filters.
 */
function canPruneBlock(
  zoneMap: Record<string, ZoneMapEntry>,
  filters: ColumnFilter[]
): boolean {
  for (let i = 0; i < filters.length; i++) {
    const f = filters[i]!
    const entry = zoneMap[f.field]
    // Column absent from block => effectively all nulls
    if (!entry) {
      if (f.value !== null && f.value !== undefined && f.op !== 'neq') {
        return true
      }
      continue
    }
    if (entry.type === 'null') {
      if (f.value !== null && f.value !== undefined && f.op !== 'neq') {
        return true
      }
      continue
    }
    if (entry.type === 'mixed' || entry.min === null || entry.max === null) {
      continue
    }

    switch (f.op) {
      case 'eq': {
        if (f.value === null || f.value === undefined) {
          if (entry.nullCount === 0) return true
        } else if (compareValues(f.value, entry.min) < 0 || compareValues(f.value, entry.max) > 0) {
          return true
        }
        break
      }
      case 'gt': {
        if (compareValues(entry.max, f.value) <= 0) return true
        break
      }
      case 'gte': {
        if (compareValues(entry.max, f.value) < 0) return true
        break
      }
      case 'lt': {
        if (compareValues(entry.min, f.value) >= 0) return true
        break
      }
      case 'lte': {
        if (compareValues(entry.min, f.value) > 0) return true
        break
      }
      case 'in': {
        if (Array.isArray(f.value)) {
          let anyPossible = false
          for (let j = 0; j < f.value.length; j++) {
            const candidate = f.value[j]
            if (candidate === null || candidate === undefined) {
              if (entry.nullCount > 0) {
                anyPossible = true
                break
              }
            } else if (
              compareValues(candidate, entry.min) >= 0 &&
              compareValues(candidate, entry.max) <= 0
            ) {
              anyPossible = true
              break
            }
          }
          if (!anyPossible) return true
        }
        break
      }
      case 'neq':
        // Only prune if entire block is equal to excluded value with no nulls
        if (
          entry.nullCount === 0 &&
          compareValues(entry.min, f.value) === 0 &&
          compareValues(entry.max, f.value) === 0
        ) {
          return true
        }
        break
    }
  }
  return false
}

// ============================================================================
// Packed Page Directory & Bounded LRU Cache
// ============================================================================

function hashCollectionTypeId(collection: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < collection.length; i++) {
    hash ^= collection.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return ((hash >>> 0) % MAX_TYPE_ID) + 1
}

function resolveBlockShift(blockRows: number, explicitShift: number | undefined): number {
  if (explicitShift !== undefined) {
    if (!Number.isInteger(explicitShift) || explicitShift < 0 || explicitShift >= 36) {
      throw new RangeError(`blockShift must be an integer in [0, 35], got ${explicitShift}`)
    }
    return explicitShift
  }
  const log2 = Math.log2(blockRows)
  if (Number.isInteger(log2) && log2 >= 0 && log2 < 36) {
    return log2
  }
  return DEFAULT_BLOCK_SHIFT
}

interface PageMeta {
  pk?: number
  pageId: string
  minKey: string
  maxKey: string
  rowCount: number
  byteSize: number
  updatedAt: number
}

interface CachedPage {
  cacheKey: string
  entries: Record<string, unknown>
  byteSize: number
}

interface ColumnBlockMeta {
  pk?: number
  blockId: number
  rowCount: number
  zoneMap: Record<string, ZoneMapEntry>
  colNames: string[]
  colPks?: number[]
}

interface ColumnDeltaState {
  upserts: Record<string, Record<string, unknown>>
  tombstones: string[]
}

// ============================================================================
// PackedSQLiteAdapter
// ============================================================================

/**
 * Multi-mode SQLite storage adapter supporting:
 * - 'row': lean WITHOUT ROWID table
 * - 'packed': 16-64 KB range-split page store (default 32 KB, cap 64 KB)
 * - 'columnar': column-shredded block store with zone maps & column-only decode
 *
 * Implements the standard StorageAdapter KV interface AND a rich collection/entity API.
 */
export class PackedSQLiteAdapter implements StorageAdapter {
  private sql: SqlStorage
  private defaultMode: StorageMode
  private collectionModes: Map<string, StorageMode>
  private pageSizeBytes: number
  private blockRows: number
  private blockShift: number
  private keyLayout: KeyLayout
  private withoutRowId: boolean
  private pageCacheMaxBytes: number
  private prefix: string
  private initialized = false
  private telemetry: StorageTelemetry = createEmptyTelemetry()

  // Deterministic collection -> numeric typeId mapping (0..131071)
  private collectionTypeIds = new Map<string, number>()
  private usedTypeIds = new Map<number, string>()

  // Plain INTEGER PRIMARY KEY sequences (strictly NO AUTOINCREMENT / sqlite_sequence)
  private lastPackedPk = 0
  private packedPkSeeded = false
  private lastColDataPk = 0
  private colDataPkSeeded = false

  // Lazy per-collection directory cache (packed mode)
  private pageDirs = new Map<string, PageMeta[]>()
  private pageSeq = new Map<string, number>()

  // Bounded LRU cache for decoded packed pages
  private pageCache = new Map<string, CachedPage>()
  private pageCacheBytes = 0

  // Lazy per-collection block metadata cache (columnar mode)
  private blockDirs = new Map<string, ColumnBlockMeta[]>()
  private nextBlockId = new Map<string, number>()

  // Table names
  private rowTable: string
  private packedTable: string
  private colBlocksTable: string
  private colDataTable: string
  private colDeltaTable: string

  constructor(sql: SqlStorage, options: PackedSQLiteAdapterOptions = {}) {
    this.sql = sql
    this.defaultMode = options.storageMode ?? 'packed'
    this.collectionModes = new Map(Object.entries(options.collectionModes ?? {}))
    this.pageSizeBytes = clampPageSize(options.pageSizeBytes)
    this.blockRows = Math.max(16, Math.floor(options.blockRows ?? DEFAULT_BLOCK_ROWS))
    this.blockShift = resolveBlockShift(this.blockRows, options.blockShift)
    this.keyLayout = options.keyLayout ?? 'integer-pk'
    this.withoutRowId = options.withoutRowId !== false
    this.pageCacheMaxBytes = Math.max(0, options.pageCacheMaxBytes ?? DEFAULT_PAGE_CACHE_MAX_BYTES)
    this.prefix = validatePrefix(options.tablePrefix ?? '')

    if (options.collectionTypeIds) {
      for (const [col, id] of Object.entries(options.collectionTypeIds)) {
        if (!Number.isInteger(id) || id < 0 || id > MAX_TYPE_ID) {
          throw new RangeError(`typeId for collection "${col}" must be in [0, ${MAX_TYPE_ID}], got ${id}`)
        }
        const existing = this.usedTypeIds.get(id)
        if (existing && existing !== col) {
          throw new Error(`Duplicate typeId ${id} for collections "${existing}" and "${col}"`)
        }
        this.collectionTypeIds.set(col, id)
        this.usedTypeIds.set(id, col)
      }
    }

    this.rowTable = `${this.prefix}row_entities`
    this.packedTable = `${this.prefix}packed_pages`
    this.colBlocksTable = `${this.prefix}col_blocks`
    this.colDataTable = `${this.prefix}col_data`
    this.colDeltaTable = `${this.prefix}col_delta`
  }

  /**
   * Resolve effective storage mode for a collection.
   */
  getMode(collection: string): StorageMode {
    return this.collectionModes.get(collection) ?? this.defaultMode
  }

  /**
   * Get primary-key layout used for packed & columnar blob tables.
   */
  getKeyLayout(): KeyLayout {
    return this.keyLayout
  }

  /**
   * Get effective bit shift for O(1) columnar block addressing.
   */
  getBlockShift(): number {
    return this.blockShift
  }

  /**
   * Resolve stable numeric `typeId` (0..131071) for a collection.
   */
  getCollectionTypeId(collection: string): number {
    const cached = this.collectionTypeIds.get(collection)
    if (cached !== undefined) return cached
    let candidate = hashCollectionTypeId(collection)
    for (let i = 0; i <= MAX_TYPE_ID; i++) {
      const owner = this.usedTypeIds.get(candidate)
      if (!owner || owner === collection) {
        this.collectionTypeIds.set(collection, candidate)
        this.usedTypeIds.set(candidate, collection)
        return candidate
      }
      candidate = (candidate % MAX_TYPE_ID) + 1
    }
    throw new Error(`Exhausted typeId space (max ${MAX_TYPE_ID + 1} collections)`)
  }

  /**
   * Get effective packed page size limit in bytes (always in [4096, 65536]).
   */
  getPageSizeBytes(): number {
    return this.pageSizeBytes
  }

  /**
   * Initialize schema tables lazily. Idempotent.
   */
  async initialize(): Promise<void> {
    if (this.initialized) return
    this.ensureInitializedSync()
  }

  private ensureInitializedSync(): void {
    if (this.initialized) return
    const wr = this.withoutRowId ? ' WITHOUT ROWID' : ''

    if (this.keyLayout === 'integer-pk') {
      // Small composite lookup tables (`row_entities`, `col_delta`) stay WITHOUT ROWID.
      // Large blob tables (`packed_pages`, `col_blocks`, `col_data`) use plain
      // `pk INTEGER PRIMARY KEY` (strictly NO AUTOINCREMENT, NO secondary indexes)
      // for 1x billed writes, native overflow pages, and FTS5 external-content parity.
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS ${this.rowTable} (
          collection TEXT NOT NULL,
          id TEXT NOT NULL,
          data TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (collection, id)
        )${wr};

        CREATE TABLE IF NOT EXISTS ${this.packedTable} (
          pk INTEGER PRIMARY KEY,
          collection TEXT NOT NULL,
          page_id TEXT NOT NULL,
          min_key TEXT NOT NULL,
          max_key TEXT NOT NULL,
          row_count INTEGER NOT NULL,
          byte_size INTEGER NOT NULL,
          payload TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS ${this.colBlocksTable} (
          pk INTEGER PRIMARY KEY,
          collection TEXT NOT NULL,
          block_id INTEGER NOT NULL,
          row_count INTEGER NOT NULL,
          zone_map TEXT NOT NULL,
          col_names TEXT NOT NULL,
          col_pks TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS ${this.colDataTable} (
          pk INTEGER PRIMARY KEY,
          collection TEXT NOT NULL,
          block_id INTEGER NOT NULL,
          col_name TEXT NOT NULL,
          encoding TEXT NOT NULL,
          data BLOB NOT NULL
        );

        CREATE TABLE IF NOT EXISTS ${this.colDeltaTable} (
          collection TEXT NOT NULL,
          payload TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (collection)
        )${wr};
      `)
    } else {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS ${this.rowTable} (
          collection TEXT NOT NULL,
          id TEXT NOT NULL,
          data TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (collection, id)
        )${wr};

        CREATE TABLE IF NOT EXISTS ${this.packedTable} (
          collection TEXT NOT NULL,
          page_id TEXT NOT NULL,
          min_key TEXT NOT NULL,
          max_key TEXT NOT NULL,
          row_count INTEGER NOT NULL,
          byte_size INTEGER NOT NULL,
          payload TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (collection, page_id)
        )${wr};

        CREATE TABLE IF NOT EXISTS ${this.colBlocksTable} (
          collection TEXT NOT NULL,
          block_id INTEGER NOT NULL,
          row_count INTEGER NOT NULL,
          zone_map TEXT NOT NULL,
          col_names TEXT NOT NULL,
          PRIMARY KEY (collection, block_id)
        )${wr};

        CREATE TABLE IF NOT EXISTS ${this.colDataTable} (
          collection TEXT NOT NULL,
          block_id INTEGER NOT NULL,
          col_name TEXT NOT NULL,
          encoding TEXT NOT NULL,
          data BLOB NOT NULL,
          PRIMARY KEY (collection, block_id, col_name)
        )${wr};

        CREATE TABLE IF NOT EXISTS ${this.colDeltaTable} (
          collection TEXT NOT NULL,
          payload TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (collection)
        )${wr};
      `)
    }

    this.initialized = true
  }

  /**
   * Telemetry snapshot for measuring billed writes/reads, bytes, pruning, and cache stats.
   */
  getTelemetry(): StorageTelemetry {
    return { ...this.telemetry }
  }

  resetTelemetry(): void {
    this.telemetry = createEmptyTelemetry()
  }

  /**
   * Clear all in-memory directory & page caches to simulate DO hibernation / cold reload.
   */
  reloadCache(): void {
    this.pageDirs.clear()
    this.pageSeq.clear()
    this.pageCache.clear()
    this.pageCacheBytes = 0
    this.blockDirs.clear()
    this.nextBlockId.clear()
    this.lastPackedPk = 0
    this.packedPkSeeded = false
    this.lastColDataPk = 0
    this.colDataPkSeeded = false
  }

  private async ensurePackedPkSeeded(): Promise<void> {
    if (this.keyLayout !== 'integer-pk' || this.packedPkSeeded) return
    const row = await this.sql
      .prepare(`SELECT COALESCE(MAX(pk), 0) AS max_pk FROM ${this.packedTable}`)
      .bind()
      .first()
    const maxPk = Number(row?.['max_pk'] ?? 0)
    if (maxPk > this.lastPackedPk) this.lastPackedPk = maxPk
    this.packedPkSeeded = true
  }

  private async ensureColDataPkSeeded(): Promise<void> {
    if (this.keyLayout !== 'integer-pk' || this.colDataPkSeeded) return
    const row = await this.sql
      .prepare(`SELECT COALESCE(MAX(pk), 0) AS max_pk FROM ${this.colDataTable}`)
      .bind()
      .first()
    const maxPk = Number(row?.['max_pk'] ?? 0)
    if (maxPk > this.lastColDataPk) this.lastColDataPk = maxPk
    this.colDataPkSeeded = true
  }

  getSql(): SqlStorage {
    return this.sql
  }

  // --------------------------------------------------------------------------
  // LRU Page Cache Helpers
  // --------------------------------------------------------------------------

  private cacheKey(collection: string, pageId: string): string {
    return `${collection}\0${pageId}`
  }

  private cacheGet(collection: string, pageId: string): Record<string, unknown> | undefined {
    if (this.pageCacheMaxBytes === 0) return undefined
    const ck = this.cacheKey(collection, pageId)
    const hit = this.pageCache.get(ck)
    if (!hit) return undefined
    // Refresh recency
    this.pageCache.delete(ck)
    this.pageCache.set(ck, hit)
    this.telemetry.cacheHits++
    return hit.entries
  }

  private cacheSet(collection: string, pageId: string, entries: Record<string, unknown>, byteSize: number): void {
    if (this.pageCacheMaxBytes === 0 || byteSize > this.pageCacheMaxBytes) return
    const ck = this.cacheKey(collection, pageId)
    const existing = this.pageCache.get(ck)
    if (existing) {
      this.pageCacheBytes -= existing.byteSize
      this.pageCache.delete(ck)
    }
    while (this.pageCacheBytes + byteSize > this.pageCacheMaxBytes && this.pageCache.size > 0) {
      const oldestKey = this.pageCache.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.pageCache.get(oldestKey)!
      this.pageCacheBytes -= oldest.byteSize
      this.pageCache.delete(oldestKey)
    }
    this.pageCache.set(ck, { cacheKey: ck, entries, byteSize })
    this.pageCacheBytes += byteSize
  }

  private cacheDelete(collection: string, pageId: string): void {
    const ck = this.cacheKey(collection, pageId)
    const existing = this.pageCache.get(ck)
    if (existing) {
      this.pageCacheBytes -= existing.byteSize
      this.pageCache.delete(ck)
    }
  }

  // --------------------------------------------------------------------------
  // Collection / Entity API (explicit mode dispatch)
  // --------------------------------------------------------------------------

  async putEntity<T = Record<string, unknown>>(
    collection: string,
    id: string,
    value: T
  ): Promise<void> {
    await this.initialize()
    const mode = this.getMode(collection)
    if (mode === 'row') {
      await this.rowPut(collection, id, value)
    } else if (mode === 'packed') {
      await this.packedPutMany(collection, new Map([[id, value]]))
    } else {
      await this.columnarPutMany(collection, new Map([[id, value as Record<string, unknown>]]))
    }
  }

  async putEntities<T = Record<string, unknown>>(
    collection: string,
    entries: Map<string, T>
  ): Promise<void> {
    if (entries.size === 0) return
    await this.initialize()
    const mode = this.getMode(collection)
    if (mode === 'row') {
      await this.rowPutMany(collection, entries)
    } else if (mode === 'packed') {
      await this.packedPutMany(collection, entries)
    } else {
      await this.columnarPutMany(collection, entries as Map<string, Record<string, unknown>>)
    }
  }

  async getEntity<T = Record<string, unknown>>(
    collection: string,
    id: string
  ): Promise<T | undefined> {
    await this.initialize()
    const mode = this.getMode(collection)
    if (mode === 'row') {
      return this.rowGet<T>(collection, id)
    } else if (mode === 'packed') {
      return this.packedGet<T>(collection, id)
    } else {
      return this.columnarGet<T>(collection, id)
    }
  }

  async getEntities<T = Record<string, unknown>>(
    collection: string,
    ids: string[]
  ): Promise<Map<string, T>> {
    if (ids.length === 0) return new Map()
    await this.initialize()
    const mode = this.getMode(collection)
    if (mode === 'row') {
      return this.rowGetMany<T>(collection, ids)
    } else if (mode === 'packed') {
      return this.packedGetMany<T>(collection, ids)
    } else {
      return this.columnarGetMany<T>(collection, ids)
    }
  }

  async deleteEntity(collection: string, id: string): Promise<void> {
    await this.initialize()
    const mode = this.getMode(collection)
    if (mode === 'row') {
      await this.rowDelete(collection, id)
    } else if (mode === 'packed') {
      await this.packedDeleteMany(collection, [id])
    } else {
      await this.columnarDeleteMany(collection, [id])
    }
  }

  async deleteEntities(collection: string, ids: string[]): Promise<void> {
    if (ids.length === 0) return
    await this.initialize()
    const mode = this.getMode(collection)
    if (mode === 'row') {
      await this.rowDeleteMany(collection, ids)
    } else if (mode === 'packed') {
      await this.packedDeleteMany(collection, ids)
    } else {
      await this.columnarDeleteMany(collection, ids)
    }
  }

  async queryEntities<T extends Record<string, unknown> = Record<string, unknown>>(
    collection: string,
    options: CollectionQueryOptions = {}
  ): Promise<T[]> {
    await this.initialize()
    const mode = this.getMode(collection)
    if (mode === 'row') {
      return this.rowQuery<T>(collection, options)
    } else if (mode === 'packed') {
      return this.packedQuery<T>(collection, options)
    } else {
      return this.columnarQuery<T>(collection, options)
    }
  }

  async countEntities(collection: string): Promise<number> {
    await this.initialize()
    const mode = this.getMode(collection)
    if (mode === 'row') {
      const row = await this.sql
        .prepare(`SELECT COUNT(*) AS cnt FROM ${this.rowTable} WHERE collection = ?`)
        .bind(collection)
        .first()
      this.telemetry.rowsRead += 1
      return Number(row?.['cnt'] ?? 0)
    } else if (mode === 'packed') {
      const dir = await this.loadPageDir(collection)
      let total = 0
      for (const p of dir) total += p.rowCount
      return total
    } else {
      const rows = await this.columnarQuery(collection, { select: ['$id'] })
      return rows.length
    }
  }

  /**
   * Flush pending columnar delta buffer into sealed column-shredded blocks.
   */
  async flushColumnar(collection: string): Promise<{ blocksWritten: number; rowsFlushed: number }> {
    await this.initialize()
    if (this.getMode(collection) !== 'columnar') {
      return { blocksWritten: 0, rowsFlushed: 0 }
    }
    return this.columnarFlushDelta(collection)
  }

  // --------------------------------------------------------------------------
  // Mode 1: Lean 'row' (WITHOUT ROWID, 0 secondary indexes)
  // --------------------------------------------------------------------------

  private async rowPut<T>(collection: string, id: string, value: T): Promise<void> {
    const serialized = JSON.stringify(value)
    const now = Date.now()
    await this.sql
      .prepare(
        `INSERT INTO ${this.rowTable} (collection, id, data, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(collection, id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`
      )
      .bind(collection, id, serialized, now, now)
      .run()
    this.telemetry.rowsWritten += 1
    this.telemetry.bytesWritten += utf8ByteLength(serialized)
  }

  private async rowPutMany<T>(collection: string, entries: Map<string, T>): Promise<void> {
    const now = Date.now()
    const upsertSql = `INSERT INTO ${this.rowTable} (collection, id, data, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(collection, id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`
    const stmt = this.sql.prepare(upsertSql)
    let pending: Promise<unknown>[] | undefined
    runSyncIfAvailable(this.sql, () => {
      for (const [id, value] of entries) {
        const serialized = JSON.stringify(value)
        const res = stmt.bind(collection, id, serialized, now, now).run()
        this.telemetry.rowsWritten += 1
        this.telemetry.bytesWritten += utf8ByteLength(serialized)
        if (res && typeof (res as Promise<unknown>).then === 'function') {
          if (!pending) pending = []
          pending.push(res as Promise<unknown>)
        }
      }
    })
    if (pending) await Promise.all(pending)
  }

  private async rowGet<T>(collection: string, id: string): Promise<T | undefined> {
    const row = await this.sql
      .prepare(`SELECT data FROM ${this.rowTable} WHERE collection = ? AND id = ?`)
      .bind(collection, id)
      .first()
    if (!row) return undefined
    const raw = row['data'] as string
    this.telemetry.rowsRead += 1
    this.telemetry.bytesRead += utf8ByteLength(raw)
    return JSON.parse(raw) as T
  }

  private async rowGetMany<T>(collection: string, ids: string[]): Promise<Map<string, T>> {
    const result = new Map<string, T>()
    const placeholders = ids.map(() => '?').join(', ')
    const res = await this.sql
      .prepare(`SELECT id, data FROM ${this.rowTable} WHERE collection = ? AND id IN (${placeholders})`)
      .bind(collection, ...ids)
      .all()
    for (const row of res.results) {
      const raw = row['data'] as string
      this.telemetry.rowsRead += 1
      this.telemetry.bytesRead += utf8ByteLength(raw)
      result.set(row['id'] as string, JSON.parse(raw) as T)
    }
    return result
  }

  private async rowDelete(collection: string, id: string): Promise<void> {
    const res = await this.sql
      .prepare(`DELETE FROM ${this.rowTable} WHERE collection = ? AND id = ?`)
      .bind(collection, id)
      .run()
    const changes = (res as SqlRunResult | undefined)?.meta?.changes ?? 1
    this.telemetry.rowsWritten += changes
  }

  private async rowDeleteMany(collection: string, ids: string[]): Promise<void> {
    const placeholders = ids.map(() => '?').join(', ')
    const res = await this.sql
      .prepare(`DELETE FROM ${this.rowTable} WHERE collection = ? AND id IN (${placeholders})`)
      .bind(collection, ...ids)
      .run()
    const changes = (res as SqlRunResult | undefined)?.meta?.changes ?? ids.length
    this.telemetry.rowsWritten += changes
  }

  private async rowQuery<T extends Record<string, unknown>>(
    collection: string,
    options: CollectionQueryOptions
  ): Promise<T[]> {
    const filters = normalizeFilters(options)
    const res = await this.sql
      .prepare(`SELECT id, data FROM ${this.rowTable} WHERE collection = ? ORDER BY id ASC`)
      .bind(collection)
      .all()

    const matched: Record<string, unknown>[] = []
    for (const row of res.results) {
      const raw = row['data'] as string
      this.telemetry.rowsRead += 1
      this.telemetry.bytesRead += utf8ByteLength(raw)
      const doc = JSON.parse(raw) as Record<string, unknown>
      if (filters.length === 0 || matchesAllFilters(doc, filters)) {
        matched.push(doc)
      }
    }

    const sorted = sortAndSlice(matched, options)
    return sorted.map((doc) => projectDoc(doc, options.select) as T)
  }

  // --------------------------------------------------------------------------
  // Mode 2: Range-Split 'packed' Page Store (16-64 KB pages, default 32 KB)
  // --------------------------------------------------------------------------

  private async loadPageDir(collection: string): Promise<PageMeta[]> {
    const cached = this.pageDirs.get(collection)
    if (cached) return cached

    const isIntPk = this.keyLayout === 'integer-pk'
    const selectCols = isIntPk
      ? 'pk, page_id, min_key, max_key, row_count, byte_size, updated_at'
      : 'page_id, min_key, max_key, row_count, byte_size, updated_at'

    const res = await this.sql
      .prepare(
        `SELECT ${selectCols}
         FROM ${this.packedTable}
         WHERE collection = ?
         ORDER BY min_key ASC`
      )
      .bind(collection)
      .all()

    const dir: PageMeta[] = []
    let maxSeq = -1
    for (const row of res.results) {
      this.telemetry.rowsRead += 1
      const pageId = row['page_id'] as string
      const match = /^p(\d+)$/.exec(pageId)
      if (match) {
        const num = Number(match[1])
        if (num > maxSeq) maxSeq = num
      }
      const meta: PageMeta = {
        pageId,
        minKey: row['min_key'] as string,
        maxKey: row['max_key'] as string,
        rowCount: Number(row['row_count']),
        byteSize: Number(row['byte_size']),
        updatedAt: Number(row['updated_at']),
      }
      if (isIntPk) {
        const pk = Number(row['pk'])
        meta.pk = pk
        if (pk > this.lastPackedPk) this.lastPackedPk = pk
      }
      dir.push(meta)
    }

    this.pageDirs.set(collection, dir)
    this.pageSeq.set(collection, maxSeq + 1)
    return dir
  }

  private allocPageId(collection: string): string {
    const next = this.pageSeq.get(collection) ?? 0
    this.pageSeq.set(collection, next + 1)
    return `p${String(next).padStart(6, '0')}`
  }

  /**
   * Binary search for the page index whose [minKey, maxKey] covers `key`.
   * Returns -1 if no page strictly contains `key`.
   */
  private findContainingPageIndex(dir: PageMeta[], key: string): number {
    let lo = 0
    let hi = dir.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      const p = dir[mid]!
      if (key < p.minKey) {
        hi = mid - 1
      } else if (key > p.maxKey) {
        lo = mid + 1
      } else {
        return mid
      }
    }
    return -1
  }

  /**
   * Find the target page index to insert `key` into, maintaining disjoint sorted ranges.
   * Always returns a valid index when `dir.length > 0`.
   */
  private findInsertPageIndex(dir: PageMeta[], key: string): number {
    let lo = 0
    let hi = dir.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      const p = dir[mid]!
      if (key < p.minKey) {
        hi = mid - 1
      } else if (key > p.maxKey) {
        lo = mid + 1
      } else {
        return mid
      }
    }
    // Insert into the preceding page if one exists, otherwise the first page
    return hi >= 0 ? hi : 0
  }

  private async loadPageEntries(
    collection: string,
    pageId: string,
    pk?: number
  ): Promise<Record<string, unknown>> {
    const cached = this.cacheGet(collection, pageId)
    if (cached) return cached

    this.telemetry.cacheMisses++
    const row =
      this.keyLayout === 'integer-pk' && pk !== undefined
        ? await this.sql
            .prepare(`SELECT payload, byte_size FROM ${this.packedTable} WHERE pk = ?`)
            .bind(pk)
            .first()
        : await this.sql
            .prepare(`SELECT payload, byte_size FROM ${this.packedTable} WHERE collection = ? AND page_id = ?`)
            .bind(collection, pageId)
            .first()

    if (!row) return {}
    const payload = row['payload'] as string
    const byteSize = Number(row['byte_size'] ?? utf8ByteLength(payload))
    this.telemetry.rowsRead += 1
    this.telemetry.bytesRead += byteSize
    const parsed = JSON.parse(payload) as Record<string, unknown>
    this.cacheSet(collection, pageId, parsed, byteSize)
    return parsed
  }

  /**
   * Split sorted `[key, value]` entries into balanced pages each <= `pageSizeBytes`.
   * Single oversized entries (> pageSizeBytes) are kept in their own 1-row page.
   */
  private splitSortedEntries(
    sortedPairs: Array<[string, unknown]>
  ): Array<{ entries: Record<string, unknown>; minKey: string; maxKey: string; rowCount: number; payload: string; byteSize: number }> {
    if (sortedPairs.length === 0) return []

    const chunks: Array<{ entries: Record<string, unknown>; minKey: string; maxKey: string; rowCount: number; payload: string; byteSize: number }> = []
    let currentObj: Record<string, unknown> = {}
    let currentBytes = 2 // "{}"
    let currentCount = 0
    let minKey = sortedPairs[0]![0]
    let maxKey = minKey

    for (let i = 0; i < sortedPairs.length; i++) {
      const [k, v] = sortedPairs[i]!
      const entryJson = JSON.stringify(k) + ':' + JSON.stringify(v)
      const addedBytes = utf8ByteLength(entryJson) + (currentCount > 0 ? 1 : 0)

      if (currentCount > 0 && currentBytes + addedBytes > this.pageSizeBytes) {
        const payload = JSON.stringify(currentObj)
        chunks.push({
          entries: currentObj,
          minKey,
          maxKey,
          rowCount: currentCount,
          payload,
          byteSize: utf8ByteLength(payload),
        })
        currentObj = {}
        currentBytes = 2
        currentCount = 0
        minKey = k
      }

      currentObj[k] = v
      currentBytes += addedBytes
      currentCount++
      maxKey = k
    }

    if (currentCount > 0) {
      const payload = JSON.stringify(currentObj)
      chunks.push({
        entries: currentObj,
        minKey,
        maxKey,
        rowCount: currentCount,
        payload,
        byteSize: utf8ByteLength(payload),
      })
    }

    return chunks
  }

  private async packedGet<T>(collection: string, key: string): Promise<T | undefined> {
    const dir = await this.loadPageDir(collection)
    const idx = this.findContainingPageIndex(dir, key)
    if (idx === -1) return undefined

    const meta = dir[idx]!
    const entries = await this.loadPageEntries(collection, meta.pageId, meta.pk)
    return Object.prototype.hasOwnProperty.call(entries, key) ? (entries[key] as T) : undefined
  }

  private async packedGetMany<T>(collection: string, keys: string[]): Promise<Map<string, T>> {
    const dir = await this.loadPageDir(collection)
    const result = new Map<string, T>()
    const byPage = new Map<string, { pk?: number; keys: string[] }>()

    for (const key of keys) {
      const idx = this.findContainingPageIndex(dir, key)
      if (idx === -1) continue
      const meta = dir[idx]!
      let bucket = byPage.get(meta.pageId)
      if (!bucket) {
        bucket = { pk: meta.pk, keys: [] }
        byPage.set(meta.pageId, bucket)
      }
      bucket.keys.push(key)
    }

    for (const [pageId, bucket] of byPage) {
      const entries = await this.loadPageEntries(collection, pageId, bucket.pk)
      for (const k of bucket.keys) {
        if (Object.prototype.hasOwnProperty.call(entries, k)) {
          result.set(k, entries[k] as T)
        }
      }
    }

    return result
  }

  private async packedPutMany<T>(collection: string, incoming: Map<string, T>): Promise<void> {
    const dir = await this.loadPageDir(collection)
    const isIntPk = this.keyLayout === 'integer-pk'
    if (isIntPk) {
      await this.ensurePackedPkSeeded()
    }
    const now = Date.now()
    const insertIntPkSql = `INSERT INTO ${this.packedTable}
      (pk, collection, page_id, min_key, max_key, row_count, byte_size, payload, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    const updateIntPkSql = `UPDATE ${this.packedTable}
      SET min_key = ?, max_key = ?, row_count = ?, byte_size = ?, payload = ?, updated_at = ?
      WHERE pk = ?`
    const upsertSql = `INSERT INTO ${this.packedTable}
      (collection, page_id, min_key, max_key, row_count, byte_size, payload, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(collection, page_id) DO UPDATE SET
        min_key = excluded.min_key,
        max_key = excluded.max_key,
        row_count = excluded.row_count,
        byte_size = excluded.byte_size,
        payload = excluded.payload,
        updated_at = excluded.updated_at`

    // Cold empty collection fast-path: sort and pack directly into <= pageSizeBytes pages
    if (dir.length === 0) {
      const sorted = Array.from(incoming.entries()).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      const chunks = this.splitSortedEntries(sorted)
      const newDir: PageMeta[] = []
      let pending: Promise<unknown>[] | undefined

      try {
        runSyncIfAvailable(this.sql, () => {
          for (const chunk of chunks) {
            const pageId = this.allocPageId(collection)
            let pk: number | undefined
            let res: unknown
            if (isIntPk) {
              pk = ++this.lastPackedPk
              res = this.sql
                .prepare(insertIntPkSql)
                .bind(pk, collection, pageId, chunk.minKey, chunk.maxKey, chunk.rowCount, chunk.byteSize, chunk.payload, now)
                .run()
            } else {
              res = this.sql
                .prepare(upsertSql)
                .bind(collection, pageId, chunk.minKey, chunk.maxKey, chunk.rowCount, chunk.byteSize, chunk.payload, now)
                .run()
            }
            this.telemetry.rowsWritten += 1
            this.telemetry.bytesWritten += chunk.byteSize
            if (chunks.length > 1) this.telemetry.pageSplits += 1
            if (res && typeof (res as Promise<unknown>).then === 'function') {
              if (!pending) pending = []
              pending.push(res as Promise<unknown>)
            }
            const meta: PageMeta = {
              pageId,
              minKey: chunk.minKey,
              maxKey: chunk.maxKey,
              rowCount: chunk.rowCount,
              byteSize: chunk.byteSize,
              updatedAt: now,
            }
            if (pk !== undefined) meta.pk = pk
            newDir.push(meta)
            this.cacheSet(collection, pageId, chunk.entries, chunk.byteSize)
          }
        })
        if (pending) await Promise.all(pending)
        if (chunks.length > 1) this.telemetry.pageSplits -= 1 // N chunks = N-1 splits
        this.pageDirs.set(collection, newDir)
      } catch (err) {
        this.pageDirs.delete(collection)
        this.packedPkSeeded = false
        throw err
      }
      return
    }

    // Group incoming updates by target page index
    const groups = new Map<number, Array<[string, T]>>()
    for (const entry of incoming.entries()) {
      const idx = this.findInsertPageIndex(dir, entry[0])
      let bucket = groups.get(idx)
      if (!bucket) {
        bucket = []
        groups.set(idx, bucket)
      }
      bucket.push(entry)
    }

    // Load affected pages before entering sync write batch
    const loaded = new Map<number, Record<string, unknown>>()
    for (const idx of groups.keys()) {
      const meta = dir[idx]!
      const existing = await this.loadPageEntries(collection, meta.pageId, meta.pk)
      loaded.set(idx, { ...existing })
    }

    // Merge and split affected pages
    const pendingWrites: Array<{
      meta: PageMeta
      isUpdate: boolean
      entries: Record<string, unknown>
      payload: string
    }> = []

    const replacements = new Map<number, PageMeta[]>()

    for (const [idx, items] of groups) {
      const originalMeta = dir[idx]!
      const merged = loaded.get(idx)!
      for (const [k, v] of items) {
        merged[k] = v
      }
      const sortedPairs = Object.keys(merged)
        .sort()
        .map((k): [string, unknown] => [k, merged[k]])

      const chunks = this.splitSortedEntries(sortedPairs)
      const replacementMetas: PageMeta[] = []

      for (let c = 0; c < chunks.length; c++) {
        const chunk = chunks[c]!
        const isUpdate = c === 0
        const pageId = isUpdate ? originalMeta.pageId : this.allocPageId(collection)
        if (c > 0) this.telemetry.pageSplits++
        const meta: PageMeta = {
          pageId,
          minKey: chunk.minKey,
          maxKey: chunk.maxKey,
          rowCount: chunk.rowCount,
          byteSize: chunk.byteSize,
          updatedAt: now,
        }
        if (isIntPk) {
          meta.pk = isUpdate ? originalMeta.pk : ++this.lastPackedPk
        }
        replacementMetas.push(meta)
        pendingWrites.push({ meta, isUpdate, entries: chunk.entries, payload: chunk.payload })
      }
      replacements.set(idx, replacementMetas)
    }

    // Execute all writes atomically (sync batch where supported)
    let pending: Promise<unknown>[] | undefined
    try {
      runSyncIfAvailable(this.sql, () => {
        for (const w of pendingWrites) {
          let res: unknown
          if (isIntPk && w.isUpdate && w.meta.pk !== undefined) {
            res = this.sql
              .prepare(updateIntPkSql)
              .bind(
                w.meta.minKey,
                w.meta.maxKey,
                w.meta.rowCount,
                w.meta.byteSize,
                w.payload,
                w.meta.updatedAt,
                w.meta.pk
              )
              .run()
          } else if (isIntPk && w.meta.pk !== undefined) {
            res = this.sql
              .prepare(insertIntPkSql)
              .bind(
                w.meta.pk,
                collection,
                w.meta.pageId,
                w.meta.minKey,
                w.meta.maxKey,
                w.meta.rowCount,
                w.meta.byteSize,
                w.payload,
                w.meta.updatedAt
              )
              .run()
          } else {
            res = this.sql
              .prepare(upsertSql)
              .bind(
                collection,
                w.meta.pageId,
                w.meta.minKey,
                w.meta.maxKey,
                w.meta.rowCount,
                w.meta.byteSize,
                w.payload,
                w.meta.updatedAt
              )
              .run()
          }
          this.telemetry.rowsWritten += 1
          this.telemetry.bytesWritten += w.meta.byteSize
          if (res && typeof (res as Promise<unknown>).then === 'function') {
            if (!pending) pending = []
            pending.push(res as Promise<unknown>)
          }
        }
      })
      if (pending) await Promise.all(pending)
    } catch (err) {
      // Crash/error safety: invalidate caches so next read reloads durable state
      this.pageDirs.delete(collection)
      this.packedPkSeeded = false
      for (const w of pendingWrites) this.cacheDelete(collection, w.meta.pageId)
      throw err
    }

    // Update directory & LRU cache after durable commit
    const updatedDir: PageMeta[] = []
    for (let i = 0; i < dir.length; i++) {
      const repl = replacements.get(i)
      if (repl) {
        for (const m of repl) updatedDir.push(m)
      } else {
        updatedDir.push(dir[i]!)
      }
    }
    updatedDir.sort((a, b) => (a.minKey < b.minKey ? -1 : a.minKey > b.minKey ? 1 : 0))
    this.pageDirs.set(collection, updatedDir)
    for (const w of pendingWrites) {
      this.cacheSet(collection, w.meta.pageId, w.entries, w.meta.byteSize)
    }
  }

  private async packedDeleteMany(collection: string, keys: string[]): Promise<void> {
    const dir = await this.loadPageDir(collection)
    if (dir.length === 0) return

    const byIdx = new Map<number, string[]>()
    for (const key of keys) {
      const idx = this.findContainingPageIndex(dir, key)
      if (idx === -1) continue
      let bucket = byIdx.get(idx)
      if (!bucket) {
        bucket = []
        byIdx.set(idx, bucket)
      }
      bucket.push(key)
    }
    if (byIdx.size === 0) return

    const now = Date.now()
    const isIntPk = this.keyLayout === 'integer-pk'
    const removePages = new Map<string, number | undefined>()
    const updates: Array<{ meta: PageMeta; entries: Record<string, unknown>; payload: string }> = []

    for (const [idx, pageKeys] of byIdx) {
      const meta = dir[idx]!
      const existing = { ...(await this.loadPageEntries(collection, meta.pageId, meta.pk)) }
      let changed = false
      for (const k of pageKeys) {
        if (Object.prototype.hasOwnProperty.call(existing, k)) {
          delete existing[k]
          changed = true
        }
      }
      if (!changed) continue

      const remainingKeys = Object.keys(existing).sort()
      if (remainingKeys.length === 0) {
        removePages.set(meta.pageId, meta.pk)
      } else {
        const payload = JSON.stringify(existing)
        const byteSize = utf8ByteLength(payload)
        const updatedMeta: PageMeta = {
          pageId: meta.pageId,
          minKey: remainingKeys[0]!,
          maxKey: remainingKeys[remainingKeys.length - 1]!,
          rowCount: remainingKeys.length,
          byteSize,
          updatedAt: now,
        }
        if (meta.pk !== undefined) updatedMeta.pk = meta.pk
        updates.push({
          meta: updatedMeta,
          entries: existing,
          payload,
        })
      }
    }

    if (removePages.size === 0 && updates.length === 0) return

    let pending: Promise<unknown>[] | undefined
    try {
      runSyncIfAvailable(this.sql, () => {
        for (const [pageId, pk] of removePages) {
          const res =
            isIntPk && pk !== undefined
              ? this.sql.prepare(`DELETE FROM ${this.packedTable} WHERE pk = ?`).bind(pk).run()
              : this.sql
                  .prepare(`DELETE FROM ${this.packedTable} WHERE collection = ? AND page_id = ?`)
                  .bind(collection, pageId)
                  .run()
          this.telemetry.rowsWritten += 1
          if (res && typeof (res as Promise<unknown>).then === 'function') {
            if (!pending) pending = []
            pending.push(res as Promise<unknown>)
          }
        }
        for (const u of updates) {
          const res =
            isIntPk && u.meta.pk !== undefined
              ? this.sql
                  .prepare(
                    `UPDATE ${this.packedTable}
                     SET min_key = ?, max_key = ?, row_count = ?, byte_size = ?, payload = ?, updated_at = ?
                     WHERE pk = ?`
                  )
                  .bind(
                    u.meta.minKey,
                    u.meta.maxKey,
                    u.meta.rowCount,
                    u.meta.byteSize,
                    u.payload,
                    u.meta.updatedAt,
                    u.meta.pk
                  )
                  .run()
              : this.sql
                  .prepare(
                    `UPDATE ${this.packedTable}
                     SET min_key = ?, max_key = ?, row_count = ?, byte_size = ?, payload = ?, updated_at = ?
                     WHERE collection = ? AND page_id = ?`
                  )
                  .bind(
                    u.meta.minKey,
                    u.meta.maxKey,
                    u.meta.rowCount,
                    u.meta.byteSize,
                    u.payload,
                    u.meta.updatedAt,
                    collection,
                    u.meta.pageId
                  )
                  .run()
          this.telemetry.rowsWritten += 1
          this.telemetry.bytesWritten += u.meta.byteSize
          if (res && typeof (res as Promise<unknown>).then === 'function') {
            if (!pending) pending = []
            pending.push(res as Promise<unknown>)
          }
        }
      })
      if (pending) await Promise.all(pending)
    } catch (err) {
      this.pageDirs.delete(collection)
      throw err
    }

    const updatedByPage = new Map(updates.map((u) => [u.meta.pageId, u.meta]))
    const newDir: PageMeta[] = []
    for (const m of dir) {
      if (removePages.has(m.pageId)) {
        this.cacheDelete(collection, m.pageId)
        continue
      }
      newDir.push(updatedByPage.get(m.pageId) ?? m)
    }
    this.pageDirs.set(collection, newDir)
    for (const u of updates) {
      this.cacheSet(collection, u.meta.pageId, u.entries, u.meta.byteSize)
    }
  }

  private async packedQuery<T extends Record<string, unknown>>(
    collection: string,
    options: CollectionQueryOptions
  ): Promise<T[]> {
    const dir = await this.loadPageDir(collection)
    const filters = normalizeFilters(options)
    const matched: Record<string, unknown>[] = []

    for (const meta of dir) {
      this.telemetry.blocksScanned++
      const entries = await this.loadPageEntries(collection, meta.pageId, meta.pk)
      const keys = Object.keys(entries)
      for (let i = 0; i < keys.length; i++) {
        const doc = entries[keys[i]!] as Record<string, unknown>
        if (filters.length === 0 || matchesAllFilters(doc, filters)) {
          matched.push(doc)
        }
      }
    }

    const sorted = sortAndSlice(matched, options)
    return sorted.map((doc) => projectDoc(doc, options.select) as T)
  }

  // --------------------------------------------------------------------------
  // Mode 3: Column-Shredded 'columnar' Block Store (Zone Maps + Late Mat.)
  // --------------------------------------------------------------------------

  private async loadBlockDir(collection: string): Promise<ColumnBlockMeta[]> {
    const cached = this.blockDirs.get(collection)
    if (cached) return cached

    const isIntPk = this.keyLayout === 'integer-pk'
    const dir: ColumnBlockMeta[] = []
    let maxId = -1

    if (isIntPk) {
      const { minPk, maxPk } = packTypeSeqRange(this.getCollectionTypeId(collection))
      const res = await this.sql
        .prepare(
          `SELECT pk, collection, block_id, row_count, zone_map, col_names, col_pks
           FROM ${this.colBlocksTable}
           WHERE pk >= ? AND pk <= ?
           ORDER BY pk ASC`
        )
        .bind(minPk, maxPk)
        .all()

      for (const row of res.results) {
        if (row['collection'] !== collection) continue
        this.telemetry.rowsRead += 1
        const blockId = Number(row['block_id'])
        if (blockId > maxId) maxId = blockId
        const zmStr = row['zone_map'] as string
        const cnStr = row['col_names'] as string
        const cpStr = row['col_pks'] as string
        this.telemetry.bytesRead += utf8ByteLength(zmStr) + utf8ByteLength(cnStr) + utf8ByteLength(cpStr)
        const colPks = JSON.parse(cpStr) as number[]
        for (let i = 0; i < colPks.length; i++) {
          if (colPks[i]! > this.lastColDataPk) this.lastColDataPk = colPks[i]!
        }
        dir.push({
          pk: Number(row['pk']),
          blockId,
          rowCount: Number(row['row_count']),
          zoneMap: JSON.parse(zmStr) as Record<string, ZoneMapEntry>,
          colNames: JSON.parse(cnStr) as string[],
          colPks,
        })
      }
    } else {
      const res = await this.sql
        .prepare(
          `SELECT block_id, row_count, zone_map, col_names
           FROM ${this.colBlocksTable}
           WHERE collection = ?
           ORDER BY block_id ASC`
        )
        .bind(collection)
        .all()

      for (const row of res.results) {
        this.telemetry.rowsRead += 1
        const blockId = Number(row['block_id'])
        if (blockId > maxId) maxId = blockId
        const zmStr = row['zone_map'] as string
        const cnStr = row['col_names'] as string
        this.telemetry.bytesRead += utf8ByteLength(zmStr) + utf8ByteLength(cnStr)
        dir.push({
          blockId,
          rowCount: Number(row['row_count']),
          zoneMap: JSON.parse(zmStr) as Record<string, ZoneMapEntry>,
          colNames: JSON.parse(cnStr) as string[],
        })
      }
    }

    this.blockDirs.set(collection, dir)
    this.nextBlockId.set(collection, maxId + 1)
    return dir
  }

  private async loadDelta(collection: string): Promise<ColumnDeltaState> {
    const row = await this.sql
      .prepare(`SELECT payload FROM ${this.colDeltaTable} WHERE collection = ?`)
      .bind(collection)
      .first()
    if (!row) return { upserts: {}, tombstones: [] }
    const raw = row['payload'] as string
    this.telemetry.rowsRead += 1
    this.telemetry.bytesRead += utf8ByteLength(raw)
    return JSON.parse(raw) as ColumnDeltaState
  }

  private async saveDelta(collection: string, delta: ColumnDeltaState): Promise<void> {
    const hasData = Object.keys(delta.upserts).length > 0 || delta.tombstones.length > 0
    if (!hasData) {
      await this.sql.prepare(`DELETE FROM ${this.colDeltaTable} WHERE collection = ?`).bind(collection).run()
      this.telemetry.rowsWritten += 1
      return
    }
    const payload = JSON.stringify(delta)
    const now = Date.now()
    await this.sql
      .prepare(
        `INSERT INTO ${this.colDeltaTable} (collection, payload, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(collection) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`
      )
      .bind(collection, payload, now)
      .run()
    this.telemetry.rowsWritten += 1
    this.telemetry.bytesWritten += utf8ByteLength(payload)
  }

  private async writeColumnarBlock(
    collection: string,
    docs: Array<Record<string, unknown>>
  ): Promise<ColumnBlockMeta> {
    if (docs.length === 0) {
      throw new Error('Cannot write empty columnar block')
    }

    const isIntPk = this.keyLayout === 'integer-pk'
    await this.loadBlockDir(collection)
    if (isIntPk) {
      await this.ensureColDataPkSeeded()
    }
    const blockId = this.nextBlockId.get(collection) ?? 0
    this.nextBlockId.set(collection, blockId + 1)
    const blockPk = isIntPk ? packTypeSeq(this.getCollectionTypeId(collection), blockId) : undefined

    // Collect union of column names
    const colSet = new Set<string>()
    for (let i = 0; i < docs.length; i++) {
      const keys = Object.keys(docs[i]!)
      for (let j = 0; j < keys.length; j++) colSet.add(keys[j]!)
    }
    const colNames = Array.from(colSet).sort()

    // Encode each column and compute zone map
    const zoneMap: Record<string, ZoneMapEntry> = {}
    const encodedCols: Array<{ pk?: number; colName: string; encoding: ColumnEncoding; data: Uint8Array }> = []
    const colPks: number[] = []

    for (const colName of colNames) {
      const values = new Array<unknown>(docs.length)
      for (let i = 0; i < docs.length; i++) {
        values[i] = docs[i]![colName]
      }
      const enc = encodeColumn(values)
      zoneMap[colName] = enc.zoneMap
      if (isIntPk) {
        const colPk = ++this.lastColDataPk
        colPks.push(colPk)
        encodedCols.push({ pk: colPk, colName, encoding: enc.encoding, data: enc.data })
      } else {
        encodedCols.push({ colName, encoding: enc.encoding, data: enc.data })
      }
    }

    const zmJson = JSON.stringify(zoneMap)
    const cnJson = JSON.stringify(colNames)
    const cpJson = isIntPk ? JSON.stringify(colPks) : ''

    let pending: Promise<unknown>[] | undefined
    try {
      runSyncIfAvailable(this.sql, () => {
        if (isIntPk && blockPk !== undefined) {
          const resMeta = this.sql
            .prepare(
              `INSERT INTO ${this.colBlocksTable} (pk, collection, block_id, row_count, zone_map, col_names, col_pks)
               VALUES (?, ?, ?, ?, ?, ?, ?)`
            )
            .bind(blockPk, collection, blockId, docs.length, zmJson, cnJson, cpJson)
            .run()
          this.telemetry.rowsWritten += 1
          this.telemetry.bytesWritten += utf8ByteLength(zmJson) + utf8ByteLength(cnJson) + utf8ByteLength(cpJson)
          if (resMeta && typeof (resMeta as Promise<unknown>).then === 'function') {
            if (!pending) pending = []
            pending.push(resMeta as Promise<unknown>)
          }

          const colStmt = this.sql.prepare(
            `INSERT INTO ${this.colDataTable} (pk, collection, block_id, col_name, encoding, data)
             VALUES (?, ?, ?, ?, ?, ?)`
          )
          for (const col of encodedCols) {
            const resCol = colStmt
              .bind(col.pk!, collection, blockId, col.colName, col.encoding, col.data)
              .run()
            this.telemetry.rowsWritten += 1
            this.telemetry.bytesWritten += col.data.byteLength
            if (resCol && typeof (resCol as Promise<unknown>).then === 'function') {
              if (!pending) pending = []
              pending.push(resCol as Promise<unknown>)
            }
          }
        } else {
          const resMeta = this.sql
            .prepare(
              `INSERT INTO ${this.colBlocksTable} (collection, block_id, row_count, zone_map, col_names)
               VALUES (?, ?, ?, ?, ?)`
            )
            .bind(collection, blockId, docs.length, zmJson, cnJson)
            .run()
          this.telemetry.rowsWritten += 1
          this.telemetry.bytesWritten += utf8ByteLength(zmJson) + utf8ByteLength(cnJson)
          if (resMeta && typeof (resMeta as Promise<unknown>).then === 'function') {
            if (!pending) pending = []
            pending.push(resMeta as Promise<unknown>)
          }

          const colStmt = this.sql.prepare(
            `INSERT INTO ${this.colDataTable} (collection, block_id, col_name, encoding, data)
             VALUES (?, ?, ?, ?, ?)`
          )
          for (const col of encodedCols) {
            const resCol = colStmt
              .bind(collection, blockId, col.colName, col.encoding, col.data)
              .run()
            this.telemetry.rowsWritten += 1
            this.telemetry.bytesWritten += col.data.byteLength
            if (resCol && typeof (resCol as Promise<unknown>).then === 'function') {
              if (!pending) pending = []
              pending.push(resCol as Promise<unknown>)
            }
          }
        }
      })
      if (pending) await Promise.all(pending)
    } catch (err) {
      this.blockDirs.delete(collection)
      this.colDataPkSeeded = false
      throw err
    }

    const meta: ColumnBlockMeta = { blockId, rowCount: docs.length, zoneMap, colNames }
    if (isIntPk && blockPk !== undefined) {
      meta.pk = blockPk
      meta.colPks = colPks
    }
    const dir = this.blockDirs.get(collection) ?? []
    dir.push(meta)
    this.blockDirs.set(collection, dir)
    return meta
  }

  private async fetchBlockColumns(
    collection: string,
    block: ColumnBlockMeta,
    colNames: string[]
  ): Promise<Map<string, unknown[]>> {
    const out = new Map<string, unknown[]>()
    if (colNames.length === 0) return out

    let res: { results: Array<Record<string, unknown>> }
    if (this.keyLayout === 'integer-pk' && block.colPks) {
      const targetPks: number[] = []
      const wanted = new Set(colNames)
      for (let i = 0; i < block.colNames.length; i++) {
        if (wanted.has(block.colNames[i]!)) {
          targetPks.push(block.colPks[i]!)
        }
      }
      if (targetPks.length === 0) return out
      const placeholders = targetPks.map(() => '?').join(', ')
      res = await this.sql
        .prepare(
          `SELECT col_name, encoding, data
           FROM ${this.colDataTable}
           WHERE pk IN (${placeholders})`
        )
        .bind(...targetPks)
        .all()
    } else {
      const placeholders = colNames.map(() => '?').join(', ')
      res = await this.sql
        .prepare(
          `SELECT col_name, encoding, data
           FROM ${this.colDataTable}
           WHERE collection = ? AND block_id = ? AND col_name IN (${placeholders})`
        )
        .bind(collection, block.blockId, ...colNames)
        .all()
    }

    for (const row of res.results) {
      const colName = row['col_name'] as string
      const encoding = row['encoding'] as ColumnEncoding
      const bytes = toUint8Array(row['data'])
      this.telemetry.rowsRead += 1
      this.telemetry.columnsRead += 1
      this.telemetry.bytesRead += bytes.byteLength
      out.set(colName, decodeColumn(encoding, bytes))
    }
    return out
  }

  /**
   * O(1) arithmetic direct block seek for append-only columnar blocks.
   *
   * Computes `pk = packBlockKey(typeId, seq, blockShift)` directly and reads
   * only the target block + requested columns with **0 directory lookup rows**.
   */
  async getBySeq<T extends Record<string, unknown> = Record<string, unknown>>(
    collection: string,
    seq: number,
    options?: { select?: string[]; blockShift?: number }
  ): Promise<T | undefined> {
    await this.initialize()
    const shift = options?.blockShift ?? this.blockShift
    const slotIdx = blockSlotIndex(seq, shift)
    const blockId = Math.floor(seq / 2 ** shift)

    let rowCount: number
    let colNames: string[]
    let colPks: number[] | undefined

    if (this.keyLayout === 'integer-pk') {
      const blockPk = packBlockKey(this.getCollectionTypeId(collection), seq, shift)
      const row = await this.sql
        .prepare(
          `SELECT collection, row_count, col_names, col_pks
           FROM ${this.colBlocksTable}
           WHERE pk = ?`
        )
        .bind(blockPk)
        .first()
      if (!row || row['collection'] !== collection) return undefined
      this.telemetry.rowsRead += 1
      this.telemetry.blocksScanned += 1
      rowCount = Number(row['row_count'])
      if (slotIdx >= rowCount) return undefined
      colNames = JSON.parse(row['col_names'] as string) as string[]
      colPks = JSON.parse(row['col_pks'] as string) as number[]
    } else {
      const row = await this.sql
        .prepare(
          `SELECT row_count, col_names
           FROM ${this.colBlocksTable}
           WHERE collection = ? AND block_id = ?`
        )
        .bind(collection, blockId)
        .first()
      if (!row) return undefined
      this.telemetry.rowsRead += 1
      this.telemetry.blocksScanned += 1
      rowCount = Number(row['row_count'])
      if (slotIdx >= rowCount) return undefined
      colNames = JSON.parse(row['col_names'] as string) as string[]
    }

    const available = new Set(colNames)
    const desiredCols =
      options?.select && options.select.length > 0
        ? options.select.filter((c) => available.has(c))
        : colNames
    if (desiredCols.length === 0) return {} as T

    const decoded = await this.fetchBlockColumns(
      collection,
      { blockId, rowCount, zoneMap: {}, colNames, colPks },
      desiredCols
    )

    const doc: Record<string, unknown> = {}
    for (let i = 0; i < desiredCols.length; i++) {
      const c = desiredCols[i]!
      const colArr = decoded.get(c)
      if (colArr) {
        const v = colArr[slotIdx]
        if (v !== undefined) doc[c] = v
      }
    }
    return doc as T
  }

  private async columnarPutMany(
    collection: string,
    entries: Map<string, Record<string, unknown>>
  ): Promise<void> {
    // Fast path for bulk inserts >= blockRows: shred directly into columnar blocks
    if (entries.size >= this.blockRows) {
      const allDocs: Array<Record<string, unknown>> = []
      for (const [id, doc] of entries) {
        allDocs.push('$id' in doc ? doc : { ...doc, $id: id })
      }
      for (let i = 0; i < allDocs.length; i += this.blockRows) {
        const slice = allDocs.slice(i, i + this.blockRows)
        await this.writeColumnarBlock(collection, slice)
      }
      // Clear any matching pending delta overrides/tombstones if present
      const delta = await this.loadDelta(collection)
      let deltaChanged = false
      if (delta.tombstones.length > 0) {
        const filtered = delta.tombstones.filter((id) => !entries.has(id))
        if (filtered.length !== delta.tombstones.length) {
          delta.tombstones = filtered
          deltaChanged = true
        }
      }
      for (const id of entries.keys()) {
        if (Object.prototype.hasOwnProperty.call(delta.upserts, id)) {
          delete delta.upserts[id]
          deltaChanged = true
        }
      }
      if (deltaChanged) {
        await this.saveDelta(collection, delta)
      }
      return
    }

    // Incremental OLTP writes go into the single-row durable delta buffer (1 write/call)
    const delta = await this.loadDelta(collection)
    const tombSet = new Set(delta.tombstones)
    for (const [id, doc] of entries) {
      delta.upserts[id] = '$id' in doc ? doc : { ...doc, $id: id }
      tombSet.delete(id)
    }
    delta.tombstones = Array.from(tombSet)

    if (Object.keys(delta.upserts).length >= this.blockRows) {
      const docs = Object.values(delta.upserts)
      delta.upserts = {}
      await this.writeColumnarBlock(collection, docs)
    }
    await this.saveDelta(collection, delta)
  }

  private async columnarFlushDelta(
    collection: string
  ): Promise<{ blocksWritten: number; rowsFlushed: number }> {
    const delta = await this.loadDelta(collection)
    const docs = Object.values(delta.upserts)
    if (docs.length === 0) return { blocksWritten: 0, rowsFlushed: 0 }

    let blocksWritten = 0
    for (let i = 0; i < docs.length; i += this.blockRows) {
      await this.writeColumnarBlock(collection, docs.slice(i, i + this.blockRows))
      blocksWritten++
    }
    delta.upserts = {}
    await this.saveDelta(collection, delta)
    return { blocksWritten, rowsFlushed: docs.length }
  }

  private async columnarDeleteMany(collection: string, ids: string[]): Promise<void> {
    const delta = await this.loadDelta(collection)
    const tombSet = new Set(delta.tombstones)
    for (const id of ids) {
      delete delta.upserts[id]
      tombSet.add(id)
    }
    delta.tombstones = Array.from(tombSet)
    await this.saveDelta(collection, delta)
  }

  private async columnarGet<T>(collection: string, id: string): Promise<T | undefined> {
    const map = await this.columnarGetMany<T>(collection, [id])
    return map.get(id)
  }

  private async columnarGetMany<T>(collection: string, ids: string[]): Promise<Map<string, T>> {
    const rows = await this.columnarQuery<Record<string, unknown>>(collection, {
      filters: [{ field: '$id', op: 'in', value: ids }],
    })
    const out = new Map<string, T>()
    for (const row of rows) {
      const id = row['$id']
      if (typeof id === 'string') out.set(id, row as T)
    }
    return out
  }

  private async columnarQuery<T extends Record<string, unknown>>(
    collection: string,
    options: CollectionQueryOptions
  ): Promise<T[]> {
    const dir = await this.loadBlockDir(collection)
    const delta = await this.loadDelta(collection)
    const tombSet = new Set(delta.tombstones)
    const filters = normalizeFilters(options)
    const hasSelect = Boolean(options.select && options.select.length > 0)
    const filterFields = Array.from(new Set(filters.map((f) => f.field)))
    const hasOverrides = Object.keys(delta.upserts).length > 0 || tombSet.size > 0
    const needIdCol = hasOverrides || (options.select?.includes('$id') ?? false)

    const matched: Record<string, unknown>[] = []

    for (const block of dir) {
      // Zone-map pruning: skip entire block before reading any column BLOBs
      if (filters.length > 0 && canPruneBlock(block.zoneMap, filters)) {
        this.telemetry.blocksPruned++
        continue
      }

      this.telemetry.blocksScanned++
      const available = new Set(block.colNames)

      // Late materialization step 1: fetch & decode filter columns (+ $id if needed for delta merge)
      const stage1Set = new Set<string>()
      for (const ff of filterFields) {
        if (available.has(ff)) stage1Set.add(ff)
      }
      if (needIdCol && available.has('$id')) stage1Set.add('$id')

      // If no filters and no $id needed, fetch all requested columns in one shot
      const stage1Cols = stage1Set.size > 0
        ? Array.from(stage1Set)
        : (hasSelect
            ? options.select!.filter((c) => available.has(c))
            : block.colNames)

      const decoded = await this.fetchBlockColumns(collection, block, stage1Cols)

      // Identify matching row indices
      const matchIndices: number[] = []
      const idCol = decoded.get('$id')

      for (let r = 0; r < block.rowCount; r++) {
        if (hasOverrides && idCol) {
          const rowId = idCol[r]
          if (typeof rowId === 'string' && (tombSet.has(rowId) || Object.prototype.hasOwnProperty.call(delta.upserts, rowId))) {
            continue
          }
        }

        let ok = true
        for (let fi = 0; fi < filters.length; fi++) {
          const f = filters[fi]!
          const colArr = decoded.get(f.field)
          const val = colArr ? colArr[r] : undefined
          if (!matchesFilter(val, f)) {
            ok = false
            break
          }
        }
        if (ok) matchIndices.push(r)
      }

      if (matchIndices.length === 0) continue

      // Late materialization step 2: fetch ONLY remaining projected columns (never unselected columns!)
      const desiredCols = hasSelect
        ? options.select!.filter((c) => available.has(c))
        : block.colNames
      const missingCols = desiredCols.filter((c) => !decoded.has(c))
      if (missingCols.length > 0) {
        const extra = await this.fetchBlockColumns(collection, block, missingCols)
        for (const [k, v] of extra) decoded.set(k, v)
      }

      // Materialize only matching rows and projected columns
      for (let m = 0; m < matchIndices.length; m++) {
        const r = matchIndices[m]!
        const doc: Record<string, unknown> = {}
        for (let ci = 0; ci < desiredCols.length; ci++) {
          const c = desiredCols[ci]!
          const colArr = decoded.get(c)
          if (colArr) {
            const v = colArr[r]
            if (v !== undefined) doc[c] = v
          }
        }
        matched.push(doc)
      }
    }

    // Merge durable delta upserts
    for (const doc of Object.values(delta.upserts)) {
      if (filters.length === 0 || matchesAllFilters(doc, filters)) {
        matched.push(hasSelect ? projectDoc(doc, options.select) : doc)
      }
    }

    return sortAndSlice(matched, options) as T[]
  }

  // --------------------------------------------------------------------------
  // Standard StorageAdapter KV Interface (delegates to default collection)
  // --------------------------------------------------------------------------

  async get<T = unknown>(key: string): Promise<T | undefined> {
    return this.getEntity<T>(DEFAULT_COLLECTION, key)
  }

  async getMany<T = unknown>(keys: string[]): Promise<Map<string, T>> {
    return this.getEntities<T>(DEFAULT_COLLECTION, keys)
  }

  async put<T = unknown>(key: string, value: T): Promise<void> {
    return this.putEntity<T>(DEFAULT_COLLECTION, key, value)
  }

  async putMany<T = unknown>(entries: Map<string, T>): Promise<void> {
    return this.putEntities<T>(DEFAULT_COLLECTION, entries)
  }

  async delete(key: string): Promise<void> {
    return this.deleteEntity(DEFAULT_COLLECTION, key)
  }

  async deleteMany(keys: string[]): Promise<void> {
    return this.deleteEntities(DEFAULT_COLLECTION, keys)
  }

  async list<T = unknown>(options: ListOptions = {}): Promise<ListResult<T>> {
    await this.initialize()
    const { prefix = '', limit = 1000, cursor, includeValues = true } = options
    const upper = prefix ? prefixUpperBound(prefix) : null
    const mode = this.getMode(DEFAULT_COLLECTION)

    let allPairs: Array<[string, T]> = []

    if (mode === 'row') {
      const conds = ['collection = ?']
      const params: unknown[] = [DEFAULT_COLLECTION]
      if (prefix) {
        conds.push('id >= ?')
        params.push(prefix)
        if (upper !== null) {
          conds.push('id < ?')
          params.push(upper)
        }
      }
      if (cursor) {
        conds.push('id > ?')
        params.push(cursor)
      }
      const cols = includeValues ? 'id, data' : 'id'
      const res = await this.sql
        .prepare(`SELECT ${cols} FROM ${this.rowTable} WHERE ${conds.join(' AND ')} ORDER BY id ASC LIMIT ?`)
        .bind(...params, limit + 1)
        .all()
      for (const row of res.results) {
        this.telemetry.rowsRead += 1
        const id = row['id'] as string
        if (includeValues) {
          const raw = row['data'] as string
          this.telemetry.bytesRead += utf8ByteLength(raw)
          allPairs.push([id, JSON.parse(raw) as T])
        } else {
          allPairs.push([id, undefined as T])
        }
      }
    } else if (mode === 'packed') {
      const dir = await this.loadPageDir(DEFAULT_COLLECTION)
      for (const meta of dir) {
        if (prefix && meta.maxKey < prefix) continue
        if (upper !== null && meta.minKey >= upper) continue
        if (cursor && meta.maxKey <= cursor) continue
        const entries = await this.loadPageEntries(DEFAULT_COLLECTION, meta.pageId, meta.pk)
        for (const k of Object.keys(entries).sort()) {
          if (prefix && !k.startsWith(prefix)) continue
          if (cursor && k <= cursor) continue
          allPairs.push([k, includeValues ? (entries[k] as T) : (undefined as T)])
        }
      }
      allPairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    } else {
      const docs = await this.columnarQuery<Record<string, unknown>>(DEFAULT_COLLECTION, {})
      for (const doc of docs) {
        const k = String(doc['$id'] ?? '')
        if (!k) continue
        if (prefix && !k.startsWith(prefix)) continue
        if (cursor && k <= cursor) continue
        allPairs.push([k, includeValues ? (doc as T) : (undefined as T)])
      }
      allPairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    }

    const hasMore = allPairs.length > limit
    const slice = hasMore ? allPairs.slice(0, limit) : allPairs
    const entries = new Map<string, T>(slice)
    const result: ListResult<T> = { entries, hasMore }
    if (hasMore && slice.length > 0) {
      result.cursor = slice[slice.length - 1]![0]
    }
    return result
  }

  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    return fn()
  }

  async has(key: string): Promise<boolean> {
    return (await this.get(key)) !== undefined
  }

  async clear(): Promise<void> {
    await this.initialize()
    const mode = this.getMode(DEFAULT_COLLECTION)
    if (mode === 'row') {
      await this.sql.prepare(`DELETE FROM ${this.rowTable} WHERE collection = ?`).bind(DEFAULT_COLLECTION).run()
    } else if (mode === 'packed') {
      await this.sql.prepare(`DELETE FROM ${this.packedTable} WHERE collection = ?`).bind(DEFAULT_COLLECTION).run()
    } else {
      await this.sql.prepare(`DELETE FROM ${this.colBlocksTable} WHERE collection = ?`).bind(DEFAULT_COLLECTION).run()
      await this.sql.prepare(`DELETE FROM ${this.colDataTable} WHERE collection = ?`).bind(DEFAULT_COLLECTION).run()
      await this.sql.prepare(`DELETE FROM ${this.colDeltaTable} WHERE collection = ?`).bind(DEFAULT_COLLECTION).run()
    }
    this.reloadCache()
  }

  async count(prefix?: string): Promise<number> {
    if (!prefix) {
      return this.countEntities(DEFAULT_COLLECTION)
    }
    const res = await this.list({ prefix, includeValues: false, limit: Number.MAX_SAFE_INTEGER })
    return res.entries.size
  }

  /**
   * Create an EpochEventStore sharing this adapter's SqlStorage connection.
   */
  createEpochEventStore(options: EpochEventStoreOptions = {}): EpochEventStore {
    return new EpochEventStore(this.sql, {
      tablePrefix: this.prefix,
      ...options,
    })
  }
}

// ============================================================================
// EpochEventStore ('epoch-drop' DROP TABLE GC vs 'ring' overwrite GC)
// ============================================================================

interface EpochRecord {
  epochId: number
  tableName: string
  rowCount: number
  minTs: number
  maxTs: number
  createdAt: number
  sealed: boolean
  lastPk: number
}

/**
 * Append-only event store optimized for Cloudflare DO SQLite billing.
 *
 * - 'epoch-drop' (default): Events append into lean WITHOUT ROWID epoch tables
 *   (0 secondary indexes = 1 billed write/event). On cleanup, expired epochs are
 *   reclaimed via `DROP TABLE`, billing **0 SQLite rows** for all dropped events
 *   (vs `1 + N_idx` rows per deleted event with row-by-row DELETE).
 *
 * - 'ring': Bounded fixed-slot overwrite ring buffer (`INTEGER PRIMARY KEY`
 *   rowid alias = 1 billed write/event, 0 DELETEs ever). Write cursor is derived
 *   from `MAX(seq)` on cold reload — zero metadata table writes!
 */
export class EpochEventStore {
  private sql: SqlStorage
  private gcMode: EventGCMode
  private keyLayout: KeyLayout
  private prefix: string
  private epochMaxRows: number
  private maxEpochs: number
  private maxAgeMs: number | undefined
  private ringCapacity: number
  private initialized = false

  private epochsMetaTable: string
  private ringTable: string
  private epochs: EpochRecord[] = []
  private activeEpoch: EpochRecord | null = null
  private nextEpochId = 1
  private ringNextSeq = 0
  private telemetry: StorageTelemetry = createEmptyTelemetry()

  constructor(sql: SqlStorage, options: EpochEventStoreOptions = {}) {
    this.sql = sql
    this.gcMode = options.gcMode ?? 'epoch-drop'
    this.keyLayout = options.keyLayout ?? 'without-rowid'
    this.prefix = validatePrefix(options.tablePrefix ?? '')
    this.epochMaxRows = Math.max(1, Math.floor(options.epochMaxRows ?? 1000))
    this.maxEpochs = Math.max(1, Math.floor(options.maxEpochs ?? 4))
    this.maxAgeMs = options.maxAgeMs
    this.ringCapacity = Math.max(1, Math.floor(options.ringCapacity ?? 4096))

    this.epochsMetaTable = `${this.prefix}event_epochs`
    this.ringTable = `${this.prefix}evt_ring`
  }

  getGCMode(): EventGCMode {
    return this.gcMode
  }

  getKeyLayout(): KeyLayout {
    return this.keyLayout
  }

  getTelemetry(): StorageTelemetry {
    return { ...this.telemetry }
  }

  resetTelemetry(): void {
    this.telemetry = createEmptyTelemetry()
  }

  async initialize(): Promise<void> {
    if (this.initialized) return

    if (this.gcMode === 'ring') {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS ${this.ringTable} (
          slot INTEGER NOT NULL PRIMARY KEY,
          seq INTEGER NOT NULL,
          id TEXT NOT NULL,
          type TEXT NOT NULL,
          timestamp INTEGER NOT NULL,
          source TEXT,
          correlation_id TEXT,
          payload TEXT NOT NULL
        );
      `)
      const row = await this.sql
        .prepare(`SELECT MAX(seq) AS max_seq FROM ${this.ringTable}`)
        .bind()
        .first()
      const maxSeq = row?.['max_seq']
      this.ringNextSeq = maxSeq === null || maxSeq === undefined ? 0 : Number(maxSeq) + 1
    } else {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS ${this.epochsMetaTable} (
          epoch_id INTEGER PRIMARY KEY,
          table_name TEXT NOT NULL,
          row_count INTEGER NOT NULL,
          min_ts INTEGER NOT NULL,
          max_ts INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          sealed INTEGER NOT NULL DEFAULT 0
        );
      `)
      await this.loadEpochs()
      if (!this.activeEpoch) {
        await this.createNewEpoch()
      }
    }

    this.initialized = true
  }

  /**
   * Simulate DO hibernation / cold reload by dropping in-memory state and re-reading metadata.
   */
  async reload(): Promise<void> {
    this.initialized = false
    this.epochs = []
    this.activeEpoch = null
    await this.initialize()
  }

  private async loadEpochs(): Promise<void> {
    const res = await this.sql
      .prepare(
        `SELECT epoch_id, table_name, row_count, min_ts, max_ts, created_at, sealed
         FROM ${this.epochsMetaTable}
         ORDER BY epoch_id ASC`
      )
      .bind()
      .all()

    this.epochs = []
    this.activeEpoch = null
    let maxId = 0
    for (const row of res.results) {
      this.telemetry.rowsRead += 1
      const epoch: EpochRecord = {
        epochId: Number(row['epoch_id']),
        tableName: row['table_name'] as string,
        rowCount: Number(row['row_count']),
        minTs: Number(row['min_ts']),
        maxTs: Number(row['max_ts']),
        createdAt: Number(row['created_at']),
        sealed: Number(row['sealed']) === 1,
        lastPk: 0,
      }
      if (epoch.epochId > maxId) maxId = epoch.epochId
      this.epochs.push(epoch)
      if (!epoch.sealed) this.activeEpoch = epoch
    }
    this.nextEpochId = maxId + 1
    // Recover exact row count, timestamp bounds & MAX(pk) for active epoch on cold reload (0 writes)
    if (this.activeEpoch) {
      const statsSql =
        this.keyLayout === 'integer-pk'
          ? `SELECT COUNT(*) AS cnt, COALESCE(MIN(timestamp), 0) AS min_ts, COALESCE(MAX(timestamp), 0) AS max_ts, COALESCE(MAX(pk), 0) AS max_pk
             FROM ${this.activeEpoch.tableName}`
          : `SELECT COUNT(*) AS cnt, COALESCE(MIN(timestamp), 0) AS min_ts, COALESCE(MAX(timestamp), 0) AS max_ts
             FROM ${this.activeEpoch.tableName}`
      const stats = await this.sql.prepare(statsSql).bind().first()
      if (stats) {
        this.telemetry.rowsRead += 1
        this.activeEpoch.rowCount = Number(stats['cnt'] ?? 0)
        this.activeEpoch.minTs = Number(stats['min_ts'] ?? 0)
        this.activeEpoch.maxTs = Number(stats['max_ts'] ?? 0)
        if (this.keyLayout === 'integer-pk') {
          this.activeEpoch.lastPk = Number(stats['max_pk'] ?? 0)
        }
      }
    }
  }

  private async createNewEpoch(): Promise<EpochRecord> {
    const epochId = this.nextEpochId++
    const tableName = `${this.prefix}evt_e${epochId}`
    const now = Date.now()

    if (this.keyLayout === 'integer-pk') {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS ${tableName} (
          pk INTEGER PRIMARY KEY,
          id TEXT NOT NULL,
          type TEXT NOT NULL,
          timestamp INTEGER NOT NULL,
          source TEXT,
          correlation_id TEXT,
          payload TEXT NOT NULL
        );
      `)
    } else {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS ${tableName} (
          id TEXT NOT NULL PRIMARY KEY,
          type TEXT NOT NULL,
          timestamp INTEGER NOT NULL,
          source TEXT,
          correlation_id TEXT,
          payload TEXT NOT NULL
        ) WITHOUT ROWID;
      `)
    }

    await this.sql
      .prepare(
        `INSERT INTO ${this.epochsMetaTable}
         (epoch_id, table_name, row_count, min_ts, max_ts, created_at, sealed)
         VALUES (?, ?, 0, 0, 0, ?, 0)`
      )
      .bind(epochId, tableName, now)
      .run()
    this.telemetry.rowsWritten += 1

    const epoch: EpochRecord = {
      epochId,
      tableName,
      rowCount: 0,
      minTs: 0,
      maxTs: 0,
      createdAt: now,
      sealed: false,
      lastPk: 0,
    }
    this.epochs.push(epoch)
    this.activeEpoch = epoch
    return epoch
  }

  /**
   * Seal current active epoch and rotate to a fresh epoch table (epoch-drop mode).
   */
  async rotate(): Promise<number> {
    await this.initialize()
    if (this.gcMode !== 'epoch-drop') return 0

    if (this.activeEpoch) {
      await this.sql
        .prepare(
          `UPDATE ${this.epochsMetaTable}
           SET row_count = ?, min_ts = ?, max_ts = ?, sealed = 1
           WHERE epoch_id = ?`
        )
        .bind(
          this.activeEpoch.rowCount,
          this.activeEpoch.minTs,
          this.activeEpoch.maxTs,
          this.activeEpoch.epochId
        )
        .run()
      this.telemetry.rowsWritten += 1
      this.activeEpoch.sealed = true
    }

    const created = await this.createNewEpoch()
    return created.epochId
  }

  async emit<P extends JsonValue = JsonValue>(
    input: EventInput<P> & { $timestamp?: number }
  ): Promise<Event<P>> {
    await this.initialize()

    const ts = typeof input.$timestamp === 'number' ? input.$timestamp : Date.now()
    const id = generateEventId()
    const payloadJson = JSON.stringify(input.payload)
    const event: Event<P> = {
      $id: id,
      type: input.type,
      payload: input.payload,
      $timestamp: ts,
    }
    if (input.source !== undefined) event.source = input.source
    if (input.correlationId !== undefined) event.correlationId = input.correlationId

    if (this.gcMode === 'ring') {
      const seq = this.ringNextSeq++
      const slot = seq % this.ringCapacity
      await this.sql
        .prepare(
          `INSERT INTO ${this.ringTable}
           (slot, seq, id, type, timestamp, source, correlation_id, payload)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(slot) DO UPDATE SET
             seq = excluded.seq,
             id = excluded.id,
             type = excluded.type,
             timestamp = excluded.timestamp,
             source = excluded.source,
             correlation_id = excluded.correlation_id,
             payload = excluded.payload`
        )
        .bind(
          slot,
          seq,
          id,
          event.type,
          ts,
          event.source ?? null,
          event.correlationId ?? null,
          payloadJson
        )
        .run()
      this.telemetry.rowsWritten += 1
      this.telemetry.bytesWritten += utf8ByteLength(payloadJson)
      return event
    }

    // epoch-drop mode
    if (!this.activeEpoch || this.activeEpoch.rowCount >= this.epochMaxRows) {
      await this.rotate()
    }
    const active = this.activeEpoch!

    if (this.keyLayout === 'integer-pk') {
      const pk = ++active.lastPk
      await this.sql
        .prepare(
          `INSERT INTO ${active.tableName} (pk, id, type, timestamp, source, correlation_id, payload)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(pk, id, event.type, ts, event.source ?? null, event.correlationId ?? null, payloadJson)
        .run()
    } else {
      await this.sql
        .prepare(
          `INSERT INTO ${active.tableName} (id, type, timestamp, source, correlation_id, payload)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .bind(id, event.type, ts, event.source ?? null, event.correlationId ?? null, payloadJson)
        .run()
    }
    this.telemetry.rowsWritten += 1
    this.telemetry.bytesWritten += utf8ByteLength(payloadJson)

    active.rowCount += 1
    if (active.minTs === 0 || ts < active.minTs) active.minTs = ts
    if (ts > active.maxTs) active.maxTs = ts

    return event
  }

  /**
   * Append a batch of events efficiently in a single synchronous write batch.
   */
  async emitBatch<P extends JsonValue = JsonValue>(
    inputs: Array<EventInput<P> & { $timestamp?: number }>
  ): Promise<Event<P>[]> {
    if (inputs.length === 0) return []
    await this.initialize()

    const emitted: Event<P>[] = []

    if (this.gcMode === 'ring') {
      const upsertSql = `INSERT INTO ${this.ringTable}
        (slot, seq, id, type, timestamp, source, correlation_id, payload)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(slot) DO UPDATE SET
          seq = excluded.seq,
          id = excluded.id,
          type = excluded.type,
          timestamp = excluded.timestamp,
          source = excluded.source,
          correlation_id = excluded.correlation_id,
          payload = excluded.payload`

      const upsertStmt = this.sql.prepare(upsertSql)
      let pending: Promise<unknown>[] | undefined
      runSyncIfAvailable(this.sql, () => {
        for (const input of inputs) {
          const ts = typeof input.$timestamp === 'number' ? input.$timestamp : Date.now()
          const id = generateEventId()
          const payloadJson = JSON.stringify(input.payload)
          const seq = this.ringNextSeq++
          const slot = seq % this.ringCapacity
          const res = upsertStmt
            .bind(slot, seq, id, input.type, ts, input.source ?? null, input.correlationId ?? null, payloadJson)
            .run()
          this.telemetry.rowsWritten += 1
          this.telemetry.bytesWritten += utf8ByteLength(payloadJson)
          if (res && typeof (res as Promise<unknown>).then === 'function') {
            if (!pending) pending = []
            pending.push(res as Promise<unknown>)
          }
          const ev: Event<P> = { $id: id, type: input.type, payload: input.payload, $timestamp: ts }
          if (input.source !== undefined) ev.source = input.source
          if (input.correlationId !== undefined) ev.correlationId = input.correlationId
          emitted.push(ev)
        }
      })
      if (pending) await Promise.all(pending)
      return emitted
    }

    // epoch-drop mode: split across rotations as needed, updating metadata once per epoch
    let cursor = 0
    while (cursor < inputs.length) {
      if (!this.activeEpoch || this.activeEpoch.rowCount >= this.epochMaxRows) {
        await this.rotate()
      }
      const active = this.activeEpoch!
      const space = Math.max(1, this.epochMaxRows - active.rowCount)
      const slice = inputs.slice(cursor, cursor + space)
      cursor += slice.length

      const isIntPk = this.keyLayout === 'integer-pk'
      const insertSql = isIntPk
        ? `INSERT INTO ${active.tableName} (pk, id, type, timestamp, source, correlation_id, payload)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        : `INSERT INTO ${active.tableName} (id, type, timestamp, source, correlation_id, payload)
           VALUES (?, ?, ?, ?, ?, ?)`
      const insertStmt = this.sql.prepare(insertSql)
      let pending: Promise<unknown>[] | undefined
      runSyncIfAvailable(this.sql, () => {
        for (const input of slice) {
          const ts = typeof input.$timestamp === 'number' ? input.$timestamp : Date.now()
          const id = generateEventId()
          const payloadJson = JSON.stringify(input.payload)
          const res = isIntPk
            ? insertStmt
                .bind(++active.lastPk, id, input.type, ts, input.source ?? null, input.correlationId ?? null, payloadJson)
                .run()
            : insertStmt
                .bind(id, input.type, ts, input.source ?? null, input.correlationId ?? null, payloadJson)
                .run()
          this.telemetry.rowsWritten += 1
          this.telemetry.bytesWritten += utf8ByteLength(payloadJson)
          if (res && typeof (res as Promise<unknown>).then === 'function') {
            if (!pending) pending = []
            pending.push(res as Promise<unknown>)
          }
          active.rowCount += 1
          if (active.minTs === 0 || ts < active.minTs) active.minTs = ts
          if (ts > active.maxTs) active.maxTs = ts
          const ev: Event<P> = { $id: id, type: input.type, payload: input.payload, $timestamp: ts }
          if (input.source !== undefined) ev.source = input.source
          if (input.correlationId !== undefined) ev.correlationId = input.correlationId
          emitted.push(ev)
        }
        // Flush epoch metadata once per batch (1 write amortized across up to epochMaxRows events)
        const metaRes = this.sql
          .prepare(
            `UPDATE ${this.epochsMetaTable}
             SET row_count = ?, min_ts = ?, max_ts = ?
             WHERE epoch_id = ?`
          )
          .bind(active.rowCount, active.minTs, active.maxTs, active.epochId)
          .run()
        this.telemetry.rowsWritten += 1
        if (metaRes && typeof (metaRes as Promise<unknown>).then === 'function') {
          if (!pending) pending = []
          pending.push(metaRes as Promise<unknown>)
        }
      })
      if (pending) await Promise.all(pending)
    }

    return emitted
  }

  async query<P extends JsonValue = JsonValue>(options: EventQueryOptions = {}): Promise<Event<P>[]> {
    await this.initialize()
    const { type, source, correlationId, since, until, limit = 100, offset = 0 } = options
    const results: Event<P>[] = []

    const pushRow = (row: Record<string, unknown>) => {
      this.telemetry.rowsRead += 1
      const rawPayload = row['payload'] as string
      this.telemetry.bytesRead += utf8ByteLength(rawPayload)
      const ev: Event<P> = {
        $id: row['id'] as EventId,
        type: row['type'] as string,
        payload: JSON.parse(rawPayload) as P,
        $timestamp: Number(row['timestamp']),
      }
      if (row['source']) ev.source = row['source'] as string
      if (row['correlation_id']) ev.correlationId = row['correlation_id'] as string
      results.push(ev)
    }

    const conds: string[] = []
    const params: unknown[] = []
    if (type) { conds.push('type = ?'); params.push(type) }
    if (source) { conds.push('source = ?'); params.push(source) }
    if (correlationId) { conds.push('correlation_id = ?'); params.push(correlationId) }
    if (since !== undefined) { conds.push('timestamp >= ?'); params.push(since) }
    if (until !== undefined) { conds.push('timestamp <= ?'); params.push(until) }
    const whereSql = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : ''

    if (this.gcMode === 'ring') {
      const res = await this.sql
        .prepare(
          `SELECT id, type, timestamp, source, correlation_id, payload
           FROM ${this.ringTable}
           ${whereSql}
           ORDER BY timestamp DESC
           LIMIT ? OFFSET ?`
        )
        .bind(...params, limit, offset)
        .all()
      for (const row of res.results) pushRow(row)
      return results
    }

    // epoch-drop mode: scan newest epochs first with epoch-level time range pruning
    for (let i = this.epochs.length - 1; i >= 0; i--) {
      const ep = this.epochs[i]!
      if (ep.sealed) {
        if (since !== undefined && ep.maxTs > 0 && ep.maxTs < since) continue
        if (until !== undefined && ep.minTs > 0 && ep.minTs > until) continue
      }
      const res = await this.sql
        .prepare(
          `SELECT id, type, timestamp, source, correlation_id, payload
           FROM ${ep.tableName}
           ${whereSql}
           ORDER BY timestamp DESC`
        )
        .bind(...params)
        .all()
      for (const row of res.results) pushRow(row)
    }

    results.sort((a, b) => b.$timestamp - a.$timestamp)
    return results.slice(offset, offset + limit)
  }

  async count(): Promise<number> {
    await this.initialize()
    if (this.gcMode === 'ring') {
      const row = await this.sql.prepare(`SELECT COUNT(*) AS cnt FROM ${this.ringTable}`).bind().first()
      this.telemetry.rowsRead += 1
      return Number(row?.['cnt'] ?? 0)
    }
    let total = 0
    for (const ep of this.epochs) {
      const row = await this.sql.prepare(`SELECT COUNT(*) AS cnt FROM ${ep.tableName}`).bind().first()
      this.telemetry.rowsRead += 1
      const c = Number(row?.['cnt'] ?? 0)
      ep.rowCount = c
      total += c
    }
    return total
  }

  getEpochs(): ReadonlyArray<Readonly<EpochRecord>> {
    return this.epochs
  }

  /**
   * Reclaim expired events.
   * - In 'epoch-drop' mode: executes `DROP TABLE` on expired sealed epochs (**0 billed SQLite rows**
   *   for all dropped event data!).
   * - In 'ring' mode: no-op because storage is inherently bounded (0 DELETE rows).
   */
  async cleanup(options?: { maxEpochs?: number; maxAgeMs?: number; now?: number }): Promise<EpochCleanupResult> {
    await this.initialize()

    if (this.gcMode === 'ring') {
      return {
        gcMode: 'ring',
        droppedEpochs: 0,
        droppedEvents: 0,
        dropTableBilledRows: 0,
        metadataRowsWritten: 0,
        deleteBilledRows: 0,
      }
    }

    const maxEpochs = options?.maxEpochs ?? this.maxEpochs
    const maxAgeMs = options?.maxAgeMs ?? this.maxAgeMs
    const now = options?.now ?? Date.now()
    const cutoff = maxAgeMs !== undefined ? now - maxAgeMs : undefined

    const toDrop: EpochRecord[] = []
    const remaining: EpochRecord[] = []

    // Always keep at least the active epoch; evaluate sealed epochs oldest-first
    const sealedCount = this.epochs.filter((e) => e.sealed).length
    let excess = Math.max(0, this.epochs.length - maxEpochs)

    for (const ep of this.epochs) {
      if (!ep.sealed) {
        remaining.push(ep)
        continue
      }
      const expiredByAge = cutoff !== undefined && ep.maxTs > 0 && ep.maxTs < cutoff
      const expiredByCount = excess > 0 && sealedCount > 0
      if (expiredByAge || expiredByCount) {
        toDrop.push(ep)
        if (expiredByCount) excess--
      } else {
        remaining.push(ep)
      }
    }

    let droppedEvents = 0
    let metadataRowsWritten = 0

    for (const ep of toDrop) {
      // DROP TABLE bills 0 rows in Cloudflare DO SQLite!
      this.sql.exec(`DROP TABLE IF EXISTS ${ep.tableName};`)
      droppedEvents += ep.rowCount
      this.telemetry.dropTableCount += 1
      this.telemetry.dropTableRowsReclaimed += ep.rowCount

      await this.sql
        .prepare(`DELETE FROM ${this.epochsMetaTable} WHERE epoch_id = ?`)
        .bind(ep.epochId)
        .run()
      metadataRowsWritten += 1
      this.telemetry.rowsWritten += 1
    }

    this.epochs = remaining

    return {
      gcMode: 'epoch-drop',
      droppedEpochs: toDrop.length,
      droppedEvents,
      dropTableBilledRows: 0,
      metadataRowsWritten,
      deleteBilledRows: 0,
    }
  }
}

// ============================================================================
// Factory Helpers
// ============================================================================

export function createPackedSQLiteAdapter(
  sql: SqlStorage,
  options?: PackedSQLiteAdapterOptions
): PackedSQLiteAdapter {
  return new PackedSQLiteAdapter(sql, options)
}

export function createColumnarSQLiteAdapter(
  sql: SqlStorage,
  options?: Omit<PackedSQLiteAdapterOptions, 'storageMode'>
): PackedSQLiteAdapter {
  return new PackedSQLiteAdapter(sql, { ...options, storageMode: 'columnar' })
}

export function createEpochEventStore(
  sql: SqlStorage,
  options?: EpochEventStoreOptions
): EpochEventStore {
  return new EpochEventStore(sql, options)
}
