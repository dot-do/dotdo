// Versioned, flat transport schema for the 13 scalar fields in k2-fixture.
// v1 positional rows, v2 constant-folded columns, v3 compressed metadata
// with raw content, v4 compressed columns including content.
export const fields = ['v', 'n', 'p', 'c'].map((name, i) => ({
  name, type: i < 2 ? 'int32' : 'string', required: true,
}))
const keys = ['ns', 'branch', 'obj', 'gen', 'seq', 'id', 'type', 'h', 'deleted', 'sentMs', 'data', 'rels', 'content']
const encoder = new TextEncoder()
export const size = value => encoder.encode(JSON.stringify(value)).length
export const limits = { members: 100, row: 64000, decoded: 256000, request: 4500000 }
function check(ok, msg) { if (!ok) throw Error(msg) }

function validate(rows) {
  check(Array.isArray(rows) && rows.length >= 1 && rows.length <= limits.members, 'member count')
  const first = rows[0]
  for (const [i, r] of rows.entries()) {
    check(r && Object.keys(r).length === keys.length && keys.every(k => Object.hasOwn(r, k) &&
      (['gen', 'seq', 'deleted', 'sentMs'].includes(k)
        ? Number.isSafeInteger(r[k]) && !Object.is(r[k], -0)
        : typeof r[k] === 'string' && r[k].isWellFormed())), 'invalid member')
    check(r.ns === first.ns && r.branch === first.branch && r.obj === first.obj && r.gen === first.gen &&
      r.gen >= 0 && r.seq > 0 && r.seq === first.seq + i && (r.deleted === 0 || r.deleted === 1), 'owner or position')
  }
  check(size(rows) <= limits.decoded, 'decoded batch too large')
}

function header(v, n) {
  check([1, 2, 3, 4].includes(v) && Number.isInteger(n) && n > 0 && n <= limits.members, 'invalid envelope')
}

async function gzip(json) {
  const stream = new Response(json).body.pipeThrough(new CompressionStream('gzip'))
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer())
  let binary = ''
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(binary)
}

async function gunzip(p) {
  const blob = Uint8Array.from(atob(p), c => c.charCodeAt(0))
  const reader = new Response(blob).body.pipeThrough(new DecompressionStream('gzip')).getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let json = '', bytes = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) return json + decoder.decode()
    bytes += value.byteLength
    if (bytes > limits.decoded) {
      await reader.cancel()
      throw Error('oversized compressed payload')
    }
    json += decoder.decode(value, { stream: true })
  }
}

export async function pack(rows, v = 3) {
  validate(rows)
  const n = rows.length
  header(v, n)
  const payload = v === 1 ? rows.map(r => keys.map(k => r[k])) : keys.map(k => {
    const values = rows.map(r => v === 3 && k === 'content' ? r.content.length : r[k])
    return values.every(value => value === values[0]) ? values[0] : values
  })
  const json = JSON.stringify(payload)
  const p = v >= 3 ? await gzip(json) : json
  const c = v === 3 ? rows.map(r => r.content).join('') : ''
  const record = { v, n, p, c }
  check(size(record) <= limits.row, 'split oversized envelope')
  return record
}

export async function unpack(record) {
  const { v, n, p, c } = record
  header(v, n)
  check(typeof p === 'string' && typeof c === 'string' && (v === 3 || c === '') &&
    size({ v, n, p, c }) <= limits.row, 'invalid fields')
  const payload = JSON.parse(v >= 3 ? await gunzip(p) : p)
  check(Array.isArray(payload) && (v === 1
    ? payload.length === n && payload.every(row => Array.isArray(row) && row.length === keys.length)
    : payload.length === keys.length && payload.every(col => !Array.isArray(col) || col.length === n)), 'invalid shape')
  let offset = 0
  const rows = Array.from({ length: n }, (_, i) => {
    const row = {}
    for (const [j, key] of keys.entries()) {
      const col = payload[j]
      let value = v === 1 ? payload[i][j] : Array.isArray(col) ? col[i] : col
      if (v === 3 && key === 'content') {
        check(Number.isSafeInteger(value) && value >= 0 && value <= c.length - offset, 'bad content length')
        value = c.slice(offset, offset += value)
      }
      row[key] = value
    }
    return row
  })
  check(offset === c.length, 'extra content')
  validate(rows)
  return rows
}
