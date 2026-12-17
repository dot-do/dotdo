import { parquetMetadataAsync, parquetReadObjects } from 'hyparquet'
import { parquetPlanGroups } from 'hyparquet/src/plan.js'
import { bucket, check } from './shared.mjs'

export function segments(part) {
  return [part, ...(part.deltas ?? [])]
}

// pin is a private, trusted snapshot read once per query. Never cache or authorize by id alone.
export async function select(pin, readRange, query) {
  const { ns, branch = 'main', table = 'docs', where = {}, includeDeleted, columns, maxBytes = 8 << 20 } = query
  check(pin.ns === ns && pin.branch === branch, 'wrong namespace or branch')
  check(table === 'docs' || table === 'rels', 'unknown table')
  const keys = table === 'docs' ? ['id'] : ['id', 'dir', 'verb', 'ref']
  const allowed = table === 'docs' ? [...keys, 'type', 'status'] : [...keys, 'type']
  const filter = includeDeleted ? {} : { deleted: { $eq: 0 } }
  const keyFilter = {}
  for (const [field, value] of Object.entries(where)) {
    check(allowed.includes(field) && typeof value === 'string', 'unsupported filter')
    filter[field] = { $eq: value }
    if (keys.includes(field)) keyFilter[field] = filter[field]
  }
  const parts = pin[table]
  const selected = where.id === undefined ? Object.values(parts) : [parts[bucket(where.id, pin.buckets)]].filter(Boolean)
  const stats = { files: 0, groups: 0, selected: 0, ranges: 0, bytes: 0, footerBytes: 0 }
  const rows = []
  const read = (part, filters, fields) => readSegment(part, readRange, stats, maxBytes, filters, fields)

  for (const part of selected) {
    if (!part.deltas?.length) {
      const result = await read(part, filter, columns)
      check(rows.length + result.length <= 16384, 'row budget exceeded')
      rows.push(...result)
      continue
    }
    // Every run contains SQLite winners, including tombstones. Only key predicates
    // can prune a replacement: an updated status must still shadow the old value.
    const fields = columns && [...new Set([...columns, ...keys, ...Object.keys(filter)])]
    const latest = new Map()
    const exact = keys.every(k => Object.hasOwn(keyFilter, k))
    const runs = segments(part)
    // For a complete primary key the first hit in newest-first order is final,
    // even if it is a tombstone or fails a later status filter.
    for (const run of exact ? runs.reverse() : runs) {
      for (const row of await read(run, keyFilter, fields)) {
        const key = table === 'docs' ? row.id : JSON.stringify(keys.map(k => row[k]))
        latest.set(key, row)
        check(latest.size <= 16384, 'row budget exceeded')
      }
      if (exact && latest.size) break
    }
    const conditions = Object.entries(filter)
    for (const row of latest.values()) {
      if (!conditions.every(([field, value]) => row[field] === value.$eq)) continue
      check(rows.length < 16384, 'row budget exceeded')
      rows.push(columns ? Object.fromEntries(columns.map(k => [k, row[k]])) : row)
    }
  }
  return { rows, stats }
}

export async function readSegment(part, readRange, stats, maxBytes, predicates, projection, coalesce = false,
  maxCoalescedBytes = 64 * 1024) {
  stats.files++
  const remote = {
    byteLength: part.size,
    async slice(start, end) {
      const length = end - start
      stats.bytes += length
      stats.ranges++
      check(stats.bytes <= maxBytes && stats.ranges <= 256, 'range budget exceeded')
      const bytes = await readRange(part, start, length)
      check(bytes?.byteLength === length, 'short range')
      return bytes
    },
  }
  // Charge one physical range, including the footer. Hyparquet slices the
  // resulting ArrayBuffer locally, retaining row-group pruning during decode.
  const file = coalesce === true && part.size <= maxCoalescedBytes ? await remote.slice(0, part.size) : remote
  const metadata = await parquetMetadataAsync(file, { initialFetchSize: part.footer })
  const options = { file, metadata, filter: predicates, columns: projection }
  stats.footerBytes += part.footer
  stats.groups += metadata.row_groups.length
  stats.selected += parquetPlanGroups(options).groups.length
  return parquetReadObjects(options)
}
