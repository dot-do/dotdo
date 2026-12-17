import { build } from 'esbuild'
import { Miniflare, Response as EdgeResponse } from 'miniflare'
import { mkdir, open, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { segments } from './reader.mjs'
import { normalizePolicy, policyFor } from './policy.mjs'
import { querySnapshot } from './reverse.mjs'
import { bucket, check, digest, headKey } from './shared.mjs'
import { History } from './branches/history.mjs'

const bundle = build({
  entryPoints: [fileURLToPath(new URL('./worker.mjs', import.meta.url))],
  bundle: true, format: 'esm', write: false, target: 'es2022',
})

export async function start({ shards = 1, buckets = 1, persist, peers, policy, packed = false } = {}) {
  const settings = normalizePolicy(policy)
  if (packed) check(buckets === 1 && shards === 1 && !Object.keys(settings.namespaces).length &&
    settings.defaults.reverseEdges === 'global' && settings.defaults.maxDeltas === 4 &&
    settings.defaults.compactRatio === 0.25, 'packed experiment needs a single global layout with default compaction')
  for (const n of [shards, buckets]) check(Number.isInteger(n) && n > 0 && n <= 64, 'invalid layout')
  const mf = new Miniflare({
    host: '127.0.0.1', port: 0, cf: false, modules: true, compatibilityDate: '2026-07-01',
    script: (await bundle).outputFiles[0].text, bindings: { BUCKETS: buckets, POLICY: settings },
    durableObjects: {
      WRITERS: { className: packed ? 'Packed' : 'Projector', useSQLite: true },
      SOURCES: { className: 'Source', useSQLite: true },
      REVERSE: { className: 'Reverse', useSQLite: true },
      MAPS: { className: 'Mapper', useSQLite: true },
    },
    serviceBindings: peers ? {
      PEERS: async request => {
        const [, lane, job] = new URL(request.url).pathname.split('/')
        const reply = await peers[Number(lane)].packet(job, await request.arrayBuffer())
        return new EdgeResponse(await reply.text(), { status: reply.status })
      },
    } : {},
    r2Buckets: ['FILES'],
    ...(persist && { durableObjectsPersist: join(persist, 'do'), r2Persist: join(persist, 'r2') }),
  })
  await mf.ready
  const files = await mf.getR2Bucket('FILES')
  const writers = Array.from({ length: shards }, (_, i) => 'layout-' + shards + '-' + buckets + '-' + i)
  async function call(path, body, writer = '', source = '') {
    const response = await mf.dispatchFetch('http://local.test/' + path + '?' + new URLSearchParams({ writer, source }),
      { method: 'POST', body: JSON.stringify(body) })
    if (!response.ok) throw new Error(await response.text())
    return response.json()
  }
  const pin = async (ns, branch = 'main') => {
    const root = await files.get(await headKey(ns, branch))
    check(root, 'no published namespace')
    return root.json()
  }
  async function indexAll(force) {
    const scopes = []
    let cursor
    do {
      const page = await files.list({ prefix: 'heads/', cursor })
      for (const { key } of page.objects) {
        const { ns, branch } = await (await files.get(key)).json()
        scopes.push({ ns, branch })
      }
      cursor = page.truncated ? page.cursor : undefined
    } while (cursor)
    return call('index', { scopes, force })
  }
  return {
    files, pin,
    history(ns) { return new History(this, ns) },
    produce: rows => call('produce', rows, writers[bucket(rows[0].ns, shards)],
      JSON.stringify([rows[0].ns, rows[0].branch, rows[0].obj])),
    map: task => call('map', task, 'analytics'),
    delta: task => call('delta', task),
    scatter: task => call('scatter', { ...task, table: 'rels', where: { dir: 'out' }, includeDeleted: true }),
    packet: (job, body) => mf.dispatchFetch('http://local.test/reduce?writer=' + job, { method: 'POST', body }),
    seal: (job, spec) => call('reduce', spec, job),
    async ingest(rows) {
      check(!packed, 'packed intake requires the ordered Source log')
      const batches = Map.groupBy(rows, r => writers[bucket(r.ns, shards)])
      const replies = await Promise.all(Array.from(batches, ([writer, batch]) => call('ingest', batch, writer)))
      return replies.reduce((sum, r) => sum + r.accepted, 0)
    },
    backlinks: (query, snapshot) => call('backlinks', { query, snapshot }),
    async pinBacklinks(sources) {
      const allowed = structuredClone(sources)
      const { pins, stats } = await call('pin-sources', allowed)
      return { stats, lookup: query => call('backlinks', { query: { ...query, sources: allowed }, snapshot: pins }) }
    },
    flushReverse: () => indexAll(false),
    compactReverse: () => indexAll(true),
    async flush({ failBeforeHead = false, failBeforeReverse = false, deferReverse = false } = {}) {
      const groups = await Promise.all(writers.map(async writer => {
        const results = []
        for (const pending of await call('pending', {}, writer)) {
          results.push(await call('publish', { ...pending, failBeforeHead }, writer))
        }
        return results
      }))
      const reports = groups.flat()
      const shared = reports.filter(r => !r.gaps && policyFor(settings, r.ns).reverseEdges === 'global')
      if (shared.length && !deferReverse) {
        const scopes = shared.map(({ ns, branch }) => ({ ns, branch }))
        shared[0].reverse = await call('index', { scopes, failBeforeCommit: failBeforeReverse })
      }
      return reports
    },
    sizes: () => Promise.all(writers.map(writer => call('size', {}, writer))),
    read: query => call('read', query),
    // Materialize ordinary inspectable files from the private local R2 emulator.
    async export(dir, ns, branch = 'main') {
      const head = await pin(ns, branch)
      const path = join(dir, await headKey(ns, branch))
      await mkdir(join(dir, 'heads'), { recursive: true })
      for (const part of [...Object.values(head.docs), ...Object.values(head.rels)].flatMap(segments)) {
        const body = await (await files.get(part.name)).arrayBuffer()
        check(await digest(body) + '.parquet' === part.name, 'corrupt export')
        const target = join(dir, part.name)
        await writeFile(target + '.tmp', new Uint8Array(body))
        await rename(target + '.tmp', target)
      }
      await writeFile(path + '.tmp', JSON.stringify(head, null, 2))
      await rename(path + '.tmp', path)
      return head
    },
    close: () => mf.dispose(),
  }
}

export async function readLocal(dir, query) {
  const path = join(dir, await headKey(query.ns, query.branch ?? 'main'))
  const pin = JSON.parse(await readFile(path, 'utf8'))
  return querySnapshot(null, pin, async (part, start, length) => {
    check(/^[a-f0-9]{64}\.parquet$/.test(part.name), 'invalid segment key')
    const file = await open(join(dir, part.name))
    try {
      const { buffer, bytesRead } = await file.read(new Uint8Array(length), 0, length, start)
      return buffer.buffer.slice(0, bytesRead)
    } finally {
      await file.close()
    }
  }, query)
}
