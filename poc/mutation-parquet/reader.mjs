import { parquetMetadataAsync, parquetReadObjects } from 'hyparquet'
import { parquetPlanGroups } from 'hyparquet/src/plan.js'
import { bucket, check, DEFAULT_READ_BYTES, MAX_RANGES, MAX_ROWS } from './shared.mjs'

export function segments(part) {
  return [part, ...(part.deltas ?? [])]
}

export const readStats = () => ({ files: 0, groups: 0, selected: 0, ranges: 0, bytes: 0, footerBytes: 0 })

export function project(row, columns) {
  return columns ? Object.fromEntries(columns.map(k => [k, row[k]])) : row
}

// Read exactly the pinned R2 range. Accessing .body on Miniflare's Node
// proxy consumes the stream, so check the method and read the bytes once.
export function ranges(files, message = 'missing, changed or invalid segment') {
  return async ({ name, etag, size }, offset, length) => {
    check(typeof etag === 'string' && etag && Number.isSafeInteger(size) && size > 0, message)
    const object = await files.get(name, { range: { offset, length }, onlyIf: { etagMatches: etag } })
    check(typeof object?.arrayBuffer === 'function' && object.etag === etag && object.size === size &&
      object.range?.offset === offset && object.range.length === length, message)
    return object.arrayBuffer()
  }
}

const docKeys = ['id']
const edgeKeys = ['id', 'dir', 'verb', 'ref']

export function predicates(table, where) {
  const allowed = table === 'docs' ? [...docKeys, 'type', 'status'] : [...edgeKeys, 'type']
  const filter = {}
  for (const [field, value] of Object.entries(where)) {
    check(allowed.includes(field) && typeof value === 'string', 'unsupported filter')
    filter[field] = { $eq: value }
  }
  return filter
}

// pin is a private, trusted snapshot read once per query. Never cache or authorize by id alone.
export async function select(pin, readRange, query, stats = readStats()) {
  const { ns, branch = 'main', table = 'docs', where = {}, includeDeleted, columns, maxBytes } = query
  check(pin.ns === ns && pin.branch === branch, 'wrong namespace or branch')
  check(table === 'docs' || table === 'rels', 'unknown table')
  const keys = table === 'docs' ? docKeys : edgeKeys
  const filter = predicates(table, where)
  if (!includeDeleted) filter.deleted = { $eq: 0 }
  const keyFilter = Object.fromEntries(Object.entries(filter).filter(([field]) => keys.includes(field)))
  const exact = keys.every(k => Object.hasOwn(keyFilter, k))
  const fields = columns && [...new Set([...columns, ...keys, ...Object.keys(filter)])]
  const parts = pin[table]
  const selected = where.id === undefined ? Object.values(parts) : [parts[bucket(where.id, pin.buckets)]].filter(Boolean)
  const rows = []
  const read = segmentReader(readRange, stats, { maxBytes })

  for (const part of selected) {
    if (!part.deltas?.length) {
      const result = await read(part, filter, columns)
      check(rows.length + result.length <= MAX_ROWS, 'row budget exceeded')
      rows.push(...result)
      continue
    }
    // Every run contains SQLite winners, including tombstones. Only key predicates
    // can prune a replacement: an updated status must still shadow the old value.
    const latest = new Map()
    const runs = segments(part)
    // For a complete primary key the first hit in newest-first order is final,
    // even if it is a tombstone or fails a later status filter.
    for (const run of exact ? runs.reverse() : runs) {
      for (const row of await read(run, keyFilter, fields)) {
        const key = table === 'docs' ? row.id : JSON.stringify(keys.map(k => row[k]))
        latest.set(key, row)
        check(latest.size <= MAX_ROWS, 'row budget exceeded')
      }
      if (exact && latest.size) break
    }
    const conditions = Object.entries(filter)
    for (const row of latest.values()) {
      if (!conditions.every(([field, value]) => row[field] === value.$eq)) continue
      check(rows.length < MAX_ROWS, 'row budget exceeded')
      rows.push(project(row, columns))
    }
  }
  return { rows, stats }
}

export function segmentReader(readRange, stats, { maxBytes = DEFAULT_READ_BYTES, coalesce = false,
  maxCoalescedBytes = 64 * 1024 } = {}) {
  return async (part, filter = {}, columns) => {
    stats.files++
    const remote = {
      byteLength: part.size,
      async slice(start, end) {
        const length = end - start
        stats.bytes += length
        stats.ranges++
        check(stats.bytes <= maxBytes && stats.ranges <= MAX_RANGES, 'range budget exceeded')
        const bytes = await readRange(part, start, length)
        check(bytes?.byteLength === length, 'short range')
        return bytes
      },
    }
    // Coalescing charges one physical range. Hyparquet still prunes row groups in memory.
    const file = coalesce === true && part.size <= maxCoalescedBytes ? await remote.slice(0, part.size) : remote
    const metadata = await parquetMetadataAsync(file, { initialFetchSize: part.footer })
    const options = { file, metadata, filter, columns }
    stats.footerBytes += part.footer
    stats.groups += metadata.row_groups.length
    stats.selected += parquetPlanGroups(options).groups.length
    return parquetReadObjects(options)
  }
}
