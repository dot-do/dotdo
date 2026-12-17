// Local fixture only. Default to the public demo head or pass disjoint docs from ONE snapshot.
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parquetReadObjects } from 'hyparquet'
import { digest, headKey } from './shared.mjs'

const { PARQUEDB_DIR, VEMI_DIR } = process.env
if (!isAbsolute(PARQUEDB_DIR || ''))
  throw Error('Usage: PARQUEDB_DIR=/path/to/datasets.do/parquedb node promote.mjs [docs.parquet ...]')
const load = file => import(pathToFileURL(join(PARQUEDB_DIR, file)))
const { buildPointSegment } = await load('src/point.ts')
const { openSmallRelease } = await load('examples/geonames/small.ts')

const scope = 'example.test/public'
const partitions = process.argv.slice(2).map(file => [file])
const fromHead = !partitions.length
if (fromHead) {
  const head = JSON.parse(await readFile(join('.local/export', await headKey(scope, 'main')), 'utf8'))
  assert(head.ns === scope && head.branch === 'main', 'Wrong public head')
  for (const base of Object.values(head.docs)) {
    partitions.push([base, ...(base.deltas ?? [])].map(({ name }) => {
      assert.match(name, /^[a-f0-9]{64}\.parquet$/)
      return join('.local/export', name)
    }))
  }
}

async function readDocs(file) {
  const input = await readFile(file)
  if (/^[a-f0-9]{64}\.parquet$/.test(basename(file)))
    assert.equal(await digest(input) + '.parquet', basename(file), 'Corrupt docs file')
  return parquetReadObjects({ file: new Uint8Array(input).buffer,
    columns: ['ns', 'branch', 'id', 'type', 'deleted', 'data'] })
}

const seen = new Set()
const points = []
for (const runs of partitions) {
  // Only the pinned head declares a valid oldest-to-newest overlay order.
  // Resolve every replacement before checking public type or tombstone.
  const latest = new Map()
  for (const file of runs) {
    const ids = new Set()
    for (const row of await readDocs(file)) {
      if (row.ns !== scope || row.branch !== 'main') {
        assert(!fromHead, 'Wrong scope in public docs segment')
        continue
      }
      assert(!ids.has(row.id), 'Duplicate ID in docs segment')
      ids.add(row.id)
      latest.set(row.id, row)
    }
  }
  for (const { id, type, deleted, data } of latest.values()) {
    assert(!seen.has(id), 'Overlapping inputs. Supply only the compacted docs snapshot.')
    seen.add(id)
    if (type !== 'Place' || deleted !== 0) continue
    const { name } = JSON.parse(data)
    assert(typeof name === 'string', 'Expected a public Place name')
    points.push({ id, json: JSON.stringify({ id, name }) })
  }
}
assert(points.length, 'No eligible public fixtures')
const { descriptor, bytes } = await buildPointSegment(points, { blockRows: 64 })
assert(bytes.length <= 256 * 1024, 'This demo supports one small file. Split the projection first.')
const release = 'places-' + descriptor.sha256
const manifest = Buffer.from(JSON.stringify({ release, segments: [descriptor] }))
const pin = { origin: 'https://assets.test', release, sha256: await digest(manifest) }
const dir = '.local/assets'
await mkdir(dir, { recursive: true })
async function install(name, data) {
  const path = join(dir, name)
  try {
    await writeFile(path, data, { flag: 'wx' })
  } catch (e) {
    if (e.code !== 'EEXIST') throw e
  }
  assert((await readFile(path)).equals(data), 'Asset readback mismatch')
}
await install(descriptor.sha256 + '.parquet', bytes)
await install(pin.sha256 + '.json', manifest)

// A cold static host returns whole files. Count the directory on every request.
const reads = []
async function asset(url, init, ResponseClass = Response, corrupt = false) {
  assert(!init.headers.has('Range'))
  assert([pin.sha256 + '.json', descriptor.sha256 + '.parquet'].some(f => url === pin.origin + '/' + f))
  const data = await readFile(join(dir, new URL(url).pathname))
  if (corrupt && url.endsWith('.parquet')) data[8] ^= 1
  reads.push(data.length)
  return new ResponseClass(data, { headers: { 'Content-Length': String(data.length) } })
}
async function probe(id, expected) {
  const reader = await openSmallRelease(pin, asset)
  assert.deepEqual(await reader.get(id), expected)
  const sizes = reads.splice(0)
  assert.deepEqual(sizes, expected ? [manifest.length, bytes.length] : [manifest.length])
  return { requests: sizes.length, bytes: sizes.reduce((a, b) => a + b, 0) }
}
const hit = await probe(points[0].id, points[0])
const miss = await probe(descriptor.max + '~', undefined)
const result = { dir, release, sha256: pin.sha256, rows: points.length,
  directoryBytes: manifest.length, parquetBytes: bytes.length, hit, miss }

// Optional local replay of the bundled Vemi Places route against the same assets.
if (VEMI_DIR) {
  const { Miniflare, Response: EdgeResponse } = await import('miniflare')
  const { compilePlaces } = await load('examples/geonames/cache-check.mjs')
  const script = await compilePlaces(join(VEMI_DIR, 'dist'), `
    import { openSmallRelease } from './small.ts'
    import api from 'places-api'
    export default { async fetch(request) {
      const RELEASE = await openSmallRelease(${JSON.stringify(pin)})
      return api.fetch(request, { RELEASE })
    } }
  `)
  result.vemiBundleBytes = Buffer.byteLength(script)
  assert(result.vemiBundleBytes < 32_000, 'Vemi bundle budget exceeded')
  let corrupt = false
  const mf = new Miniflare({
    cf: false, host: '127.0.0.1', compatibilityDate: '2026-01-01', modules: true, script,
    outboundService: req => asset(req.url, req, EdgeResponse, corrupt),
  })
  try {
    result.vemiStatuses = []
    for (const [id, status] of [[points[0].id, 200], [descriptor.max + '~', 404], [points[0].id, 503]]) {
      corrupt = status === 503
      const url = 'https://example.test/places/' + encodeURIComponent(id)
      const response = await mf.dispatchFetch(url)
      assert.equal(response.status, status)
      const body = await response.json()
      if (status === 200) assert.deepEqual(body, { ...JSON.parse(points[0].json), discover: { Place: url } })
      assert.deepEqual(reads.splice(0), status === 404 ? [manifest.length] : [manifest.length, bytes.length])
      result.vemiStatuses.push(status)
    }
  } finally {
    await mf.dispose()
  }
}
console.log(JSON.stringify(result, null, 2))
