// Local static asset router versus one in-memory lookup in a Worker.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Miniflare } from 'miniflare'
import { parquetReadObjects } from 'hyparquet'
import { encode } from '../projector.mjs'

const sha = text => createHash('sha256').update(text).digest('hex')
const shard = id => parseInt(sha(id).slice(0, 2), 16)
const scope = 'example.test/public'
const key = i => 'Place/' + i
const n = 4096
function fixture(i) {
  return { id: key(i), ns: scope, branch: 'main', type: 'Place', deleted: 0,
    data: JSON.stringify({ name: 'Place ' + i, privateDetail: 'REDACTED' }) }
}

export async function compile(runs, hotIds, assets) {
  const rows = new Map()
  for (const file of runs) for (const r of await parquetReadObjects({ file })) {
    if (r.ns === scope && r.branch === 'main') rows.set(r.id, r)
  }
  const buckets = Array.from({ length: 256 }, () => [])
  const hot = new Map()
  function store(value) {
    const bytes = JSON.stringify(value)
    const hash = sha(bytes)
    assets.set(hash, bytes)
    return hash
  }
  for (const { id, type, deleted, data } of rows.values()) {
    if (type !== 'Place' || deleted !== 0) continue
    const { name } = JSON.parse(data)
    assert.equal(typeof name, 'string')
    const doc = { id, name }
    // Each key has one location. The client tests the exact hot set first.
    if (hotIds.has(id)) hot.set(id, store(doc))
    else buckets[shard(id)].push(doc)
  }
  return store({ scope, hot: [...hot], pages: buckets.map(store) })
}

export function locate(manifest, id) {
  return manifest.hot.get(id) ?? manifest.pages[shard(id)]
}

export function resolve(manifest, id, bytes) {
  assert.equal(sha(bytes), locate(manifest, id), 'unexpected asset digest')
  const data = JSON.parse(bytes)
  if (manifest.hot.has(id)) {
    assert.equal(data.id, id)
    return data
  }
  return data.find(doc => doc.id === id) ?? null
}

function workload() {
  // Deterministic Zipf(1) over the original ranking with every tenth draw absent.
  let total = 0, state = 20261217
  const cumulative = Array.from({ length: n }, (_, i) => total += 1 / (i + 1))
  return Array.from({ length: 2048 }, (_, i) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    const draw = total * state / 2 ** 32
    return i % 10 ? key(cumulative.findIndex(v => v >= draw)) : key(n + i)
  })
}

export async function run() {
  const first = Array.from({ length: n }, (_, i) => fixture(i))
  const base = encode(first)
  const edits = encode([{ ...fixture(0), deleted: 1 }, { ...fixture(1), data: '{"name":"Updated"}' },
    { ...fixture(2), type: 'Internal' }, { ...fixture(3), ns: 'private' }, { ...fixture(4), branch: 'draft' }])
  const assets = new Map()
  const hot = new Set(Array.from({ length: 64 }, (_, i) => key(i)))
  const oldRoot = await compile([base], hot, assets)
  const before = assets.size
  const root = await compile([base, edits], hot, assets)
  const added = assets.size - before
  // Independent oracle from fixture rules. Only public responses enter the control.
  const oracle = new Map(first.map(({ id }, i) => [id, { id, name: 'Place ' + i }]))
  oracle.delete(key(0))
  oracle.set(key(1), { id: key(1), name: 'Updated' })
  oracle.delete(key(2))
  const dir = await mkdtemp(join(tmpdir(), 'point-assets-'))
  let mf, invoked = 0
  try {
    for (const [hash, bytes] of assets) {
      assert(!bytes.includes('REDACTED'))
      await writeFile(join(dir, hash + '.json'), bytes)
    }
    mf = new Miniflare({
      host: '127.0.0.1', port: 0, cf: false, modules: true, compatibilityDate: '2026-07-01',
      assets: { directory: dir, routerConfig: { has_user_worker: true }, assetConfig: { html_handling: 'none' } },
      script: 'const lookup = new Map(' + JSON.stringify([...oracle]) + ');' +
        `export default { async fetch(request) {
          const url = new URL(request.url)
          const headers = { 'x-fixture-worker': 'called' }
          return url.pathname === '/lookup' ? Response.json(lookup.get(url.searchParams.get('id')) ?? null, { headers })
            : new Response(null, { status: 404, headers })
        }}`,
    })
    const baseURL = await mf.ready
    const fetchText = async path => {
      // Reuse the loopback connection during the cache-disabled sweep.
      const response = await fetch(new URL(path, baseURL), { redirect: 'error' })
      if (response.headers.get('x-fixture-worker') === 'called') invoked++
      assert.equal(response.status, 200, 'missing object is an error')
      return response.text()
    }
    const asset = hash => fetchText(hash + '.json')
    const open = async pin => {
      const bytes = await asset(pin)
      assert.equal(sha(bytes), pin)
      const { hot, pages } = JSON.parse(bytes)
      return { hot: new Map(hot), pages, bytes: Buffer.byteLength(bytes) }
    }
    const a = await open(oldRoot), b = await open(root)
    const read = async (m, id) => resolve(m, id, await asset(locate(m, id)))
    assert.deepEqual(await read(a, key(0)), { id: key(0), name: 'Place 0' })
    assert.equal(await read(b, key(0)), null)
    assert.equal((await read(a, key(1))).name, 'Place 1')
    assert.equal((await read(b, key(1))).name, 'Updated')
    assert.equal(invoked, 0)
    for (let i = 0; i < n; i++) {
      const id = key(i)
      assert.deepEqual(resolve(b, id, assets.get(locate(b, id))), oracle.get(id) ?? null)
    }
    const queries = workload()
    const measure = async (direct, cache) => {
      const seen = new Map()
      let bytes = direct ? b.bytes : 0, requests = direct ? 1 : 0, hits = 0, hot = 0
      const initial = invoked
      for (const id of queries) {
        const path = direct ? locate(b, id) + '.json' : 'lookup?id=' + encodeURIComponent(id)
        let text = cache ? seen.get(path) : undefined
        if (text === undefined) {
          text = await fetchText(path)
          bytes += Buffer.byteLength(text)
          requests++
          if (cache) seen.set(path, text)
        }
        const value = direct ? resolve(b, id, text) : JSON.parse(text)
        assert.deepEqual(value, oracle.get(id) ?? null)
        if (value) hits++
        if (direct && b.hot.has(id)) hot++
      }
      const invocations = invoked - initial
      assert.equal(invocations, direct ? 0 : requests)
      return { route: direct ? 'assets' : 'worker', cache, queries: queries.length, hits, misses: queries.length - hits,
        ...(direct && { hot }), requests, invocations, bytes }
    }
    const results = []
    for (const cache of [false, true]) for (const direct of [false, true]) results.push(await measure(direct, cache))
    await assert.rejects(asset('0'.repeat(64)), /missing object/)
    return { sourceRows: n, currentRows: oracle.size, hotKeys: b.hot.size, pages: b.pages.length,
      filesBothReleases: assets.size, newFiles: added, manifestBytes: b.bytes,
      largestPage: Math.max(...b.pages.map(h => Buffer.byteLength(assets.get(h)))), results }
  } finally {
    try { await mf?.dispose() } finally { await rm(dir, { recursive: true, force: true }) }
  }
}

if (import.meta.main) console.log(JSON.stringify(await run(), null, 2))
