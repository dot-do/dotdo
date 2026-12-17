import { event } from '../transport/k2-fixture.mjs'
import { pack, unpack, size, limits } from './codec.mjs'

// Testing only. Fixed data and clock keep every timing sample comparable.
const encoder = new TextEncoder()
const byteLength = value => encoder.encode(value).byteLength
function member(i, shape) {
  const row = event(i, 1797514437512 + Math.floor(i / 500))
  if (shape === 'small') row.content = ''
  if (shape === 'text') row.content = ('Store ' + i + ' on Main Street. Open daily. ').repeat(20).slice(0, row.content.length)
  return row
}

async function batch(rows, v) {
  try { return [await pack(rows, v)] }
  catch (err) {
    if (rows.length <= 1 || err.message !== 'split oversized envelope') throw err
    const mid = Math.ceil(rows.length / 2)
    return [...await batch(rows.slice(0, mid), v), ...await batch(rows.slice(mid), v)]
  }
}

async function measure({ v, shape, width }) {
  const stats = { shape, v, width, sends: 0, rows: 0, recovered: 0, inputBytes: 0, requestBytes: 0,
    ndjsonBytes: 0, maxRow: 0, maxField: 0, maxRequest: 0 }
  for (let start = 0; start < 5000; start += 500) {
    const rows = Array.from({ length: 500 }, (_, i) => member(start + i, shape))
    const records = []
    if (!v) records.push(...rows)
    else for (let i = 0; i < rows.length; i += width) records.push(...await batch(rows.slice(i, i + width), v))
    const request = JSON.stringify(records)
    const requestBytes = byteLength(request)
    if (requestBytes > limits.request) throw Error('request too large')
    stats.requestBytes += requestBytes
    stats.maxRequest = Math.max(stats.maxRequest, requestBytes)
    stats.sends++
    stats.rows += records.length
    // Simulated projection of declared fields to uncompressed NDJSON.
    const lines = JSON.parse(request).map(record => {
      const bytes = size(record)
      stats.inputBytes += bytes
      stats.maxRow = Math.max(stats.maxRow, bytes)
      for (const value of Object.values(record)) {
        if (typeof value === 'string') stats.maxField = Math.max(stats.maxField, byteLength(value))
      }
      return JSON.stringify(record)
    }).join('\n') + '\n'
    stats.ndjsonBytes += byteLength(lines)
    for (const line of lines.trimEnd().split('\n')) {
      const record = JSON.parse(line)
      const decoded = v ? await unpack(record) : [record]
      for (const row of decoded) {
        if (JSON.stringify(row) !== JSON.stringify(rows[stats.recovered - start])) throw Error('member mismatch')
        stats.recovered++
      }
    }
  }
  return stats
}

export default { async fetch(request) {
  return Response.json(await measure(await request.json()))
} }
