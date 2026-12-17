import { parquetReadObjects } from 'hyparquet'
import { select } from '../reader.mjs'
import { backlinks, syncReverse } from '../reverse.mjs'
import { digest, headKey, check } from '../shared.mjs'
export { Projector } from '../projector.mjs'

const batches = 100, width = 50, fanout = 8
const target = 'https://schema.org.ai/Dataset'
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))

// 100 batches per scenario. Each source owns a contiguous sequence per namespace.
function plan(sources, writers, globalIndex) {
  const prefix = 'bench.invalid/' + sources + '-' + writers
  const lanes = Array.from({ length: writers }, (_, i) => ({
    ns: prefix + '/' + i, heads: {}, rows: 0,
  }))
  const senders = Array.from({ length: sources }, () => [])
  for (let i = 0; i < batches; i++) {
    const src = i % sources, obj = 's' + src
    const lane = lanes[i % writers]
    const first = (lane.heads[obj] || 0) + 1
    senders[src].push({ ns: lane.ns, obj, first, start: i * width, length: width, globalIndex })
    lane.heads[obj] = first + width - 1
    lane.rows += width
  }
  return { lanes, senders }
}

export function row({ ns, obj, start, first, edit, globalIndex }, i) {
  const n = i + start, seq = first + i, id = obj + ':' + n
  // Repeatable, varied ASCII payload so the writer cannot dictionary-code one constant.
  let x = 1009 + n, content = ''
  for (let j = 0; j < 256; j++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0
    content += String.fromCharCode(48 + (x >>> 26))
  }
  return {
    ns, branch: 'main', obj, gen: 1, seq, id, type: 'Place', deleted: 0, content,
    h: String(x + seq), data: JSON.stringify({ name: 'Place ' + n, status: edit ? 'updated' : 'open', count: n }),
    rels: [{ verb: 'near', ref: globalIndex ? target : 'topic:' + (n % 31), deleted: globalIndex && edit ? 1 : 0 }],
  }
}

export async function call(binding, name, path, data) {
  const res = await binding.getByName(name).fetch('https://internal/' + path, {
    method: 'POST', body: JSON.stringify(data),
  })
  if (!res.ok) throw Error(path + ' failed ' + res.status)
  return res.json()
}

// Stand-in for committed app changes. Append the full batch before forwarding.
export class Source {
  constructor(ctx, env) {
    this.sql = ctx.storage.sql
    this.env = env
    this.sql.exec('CREATE TABLE IF NOT EXISTS log(ns TEXT, first INTEGER, last INTEGER, payload TEXT, PRIMARY KEY(ns,first))')
  }
  async fetch(request) {
    if (new URL(request.url).pathname === '/touch') return Response.json(this.sql.databaseSize)
    if (new URL(request.url).pathname === '/probe') return Response.json(await call(this.env.WRITERS, 'probe', 'size', {}))
    const batch = await request.json()
    const { ns, first, length } = batch
    const rows = Array.from({ length }, (_, i) => row(batch, i))
    const payload = JSON.stringify(rows)
    const [prev] = this.sql.exec('SELECT payload FROM log WHERE ns=? AND first=?', ns, first)
    if (prev) check(prev.payload === payload, 'source conflict')
    else {
      const high = this.sql.exec('SELECT coalesce((SELECT last FROM log WHERE ns=? ORDER BY first DESC LIMIT 1),0) AS high', ns).one().high
      check(first === high + 1, 'source gap')
      this.sql.exec('INSERT INTO log VALUES (?,?,?,?)', ns, first, first + length - 1, payload)
    }
    const result = await call(this.env.WRITERS, ns, 'ingest', rows)
    return Response.json({ bytes: payload.length, accepted: result.accepted, sqlWrites: result.sqlWrites })
  }
}

async function verify(env, lane, batch, edit) {
  const files = env.FILES, packed = env.BUCKETS === 1
  const { ns, heads, rows } = lane
  const { globalIndex } = batch
  const root = await files.get(await headKey(ns, 'main'))
  const pin = await root.json()
  check(pin.ns === ns && pin.branch === 'main' && pin.reverseEdges === (globalIndex ? 'global' : 'local'), 'wrong pin')
  if (packed) {
    check(pin.writer === env.WRITERS.idFromName(ns).toString() && pin.buckets === 1 &&
      pin.packedThrough === rows / width + Number(edit), 'wrong packed writer or prefix')
  }
  const expected = new Map(Object.entries(heads))
  for (const { obj, gen, high, received } of pin.streams) {
    check(gen === 1 && received === high && expected.get(obj) === high, 'unexpected source head')
    expected.delete(obj)
  }
  check(!expected.size, 'missing source')
  const counts = { docs: 0, in: 0, out: 0 }
  // Full initial readback, independent of the sampled range queries.
  if (!edit) for (const table of ['docs', 'rels']) {
    for (const part of Object.values(pin[table])) {
      const data = await (await files.get(part.name)).arrayBuffer()
      check(await digest(data) + '.parquet' === part.name, 'digest mismatch')
      const columns = table === 'docs' ? (packed ? ['id', 'obj', 'seq'] : ['id']) : ['dir']
      const result = await parquetReadObjects({ file: data, columns })
      check(result.length === part.rows, 'part count')
      if (packed && table === 'docs') for (const [i, r] of result.entries()) {
        const n = Number(r.id.split(':')[1])
        check(heads[r.obj] === width && r.obj === 's' + Math.floor(n / width) && r.id === r.obj + ':' + n &&
          r.seq === (n % width) + 1 && (!i || result[i-1].id < r.id), 'wrong owner, sequence or sort order')
      }
      for (const r of result) counts[table === 'docs' ? 'docs' : r.dir]++
    }
    check(table === 'docs' ? counts.docs === rows : counts.in === (globalIndex ? 0 : rows) && counts.out === rows, 'row count')
  }
  const read = async (part, offset, length) => {
    const obj = await files.get(part.name, { range: { offset, length }, onlyIf: { etagMatches: part.etag } })
    check(obj?.body && obj.size === part.size && obj.range?.offset === offset && obj.range.length === length, 'bad range')
    return obj.arrayBuffer()
  }
  const sample = row(batch, 0)
  const point = await select(pin, read, { ns, where: { id: sample.id }, columns: ['data', 'seq'] })
  check(point.rows.length === 1 && point.rows[0].data === sample.data && point.rows[0].seq === sample.seq, 'point')
  if (globalIndex) {
    const edge = await select(pin, read, { ns, table: 'rels', includeDeleted: true, where: {
      id: sample.id, dir: 'out', ref: target, verb: 'near',
    }, columns: ['seq', 'deleted'] })
    check(edge.rows.length === 1 && edge.rows[0].seq === sample.seq && edge.rows[0].deleted === Number(edit), 'outgoing')
    return { sourcesChecked: pin.streams.length, ...(!edit && counts), headBytes: root.size,
      point: point.stats, outgoing: edge.stats }
  }
  const edge = await select(pin, read, { ns, table: 'rels', where: {
    id: sample.rels[0].ref, dir: 'in', ref: sample.id, verb: 'near',
  }, columns: ['seq'] })
  check(edge.rows.length === 1 && edge.rows[0].seq === sample.seq, 'inverse')
  return { sourcesChecked: pin.streams.length, ...(!edit && counts), headBytes: root.size,
    point: point.stats, incoming: edge.stats }
}

// Fixed scopes are granted by the harness. Never take a scope list from the HTTP request.
async function reverseCheck(env, scopes, edit) {
  async function verifyLinks(sources, pending) {
    const start = Date.now()
    const { rows, stats } = await backlinks(env.FILES, { sources, target, verb: 'near' })
    const elapsedMs = Date.now() - start
    check(stats.indexedScopes === sources.length && stats.pendingFiles === pending, 'unexpected reverse coverage')
    const expected = new Set()
    for (let n = edit ? 1 : 0; n < batches * width; n++) {
      const src = Math.floor(n / width)
      const lane = src % 4
      if (lane < sources.length) expected.add(scopes[lane].ns + '/s' + src + ':' + n)
    }
    for (const r of rows) {
      check(r.branch === 'main' && r.id === target && r.verb === 'near' && r.dir === 'in' &&
        !r.deleted && expected.delete(r.ns + '/' + r.ref), 'unexpected or duplicate backlink')
    }
    check(!expected.size, 'missing backlink')
    return { rows: rows.length, elapsedMs, stats }
  }
  const lookups = async pending => ({
    all: await verifyLinks(scopes, pending),
    restricted: await verifyLinks(scopes.slice(0, 1), pending),
  })
  const tail = edit ? await lookups(1) : undefined
  const start = Date.now()
  const sync = await syncReverse(env.FILES, env.POLICY, { scopes })
  sync.elapsedMs = Date.now() - start
  check(sync.written === 1 && sync.scopes === (edit ? 1 : 4), 'unexpected reverse writes')
  return { target, tail, sync, indexed: await lookups(0) }
}

async function run(env, sources, writers, edit) {
  const globalIndex = env.POLICY.defaults.reverseEdges === 'global'
  check(!globalIndex || sources === 100 && writers === 4, 'unexpected global layout')
  let { lanes, senders } = plan(sources, writers, globalIndex)
  const scopes = lanes.map(({ ns }) => ({ ns, branch: 'main' }))
  if (edit) {
    lanes = [lanes[0]]
    senders = [[{ ...senders[0][0], first: ++lanes[0].heads.s0, length: 1, edit: true }]]
  }
  const samples = new Map(senders.flat().map(batch => [batch.ns, batch]))
  let next = 0, bytes = 0, accepted = 0, retries = 0, intakeSqlWrites = 0
  const start = Date.now()
  const workers = Array.from({ length: Math.min(fanout, senders.length) }, async () => {
    while (next < senders.length) for (const batch of senders[next++]) {
      const forward = () => call(env.SOURCES, sources + '-' + writers + '/' + batch.obj, 'append', batch)
      const result = await forward().catch(async err => {
        if (++retries > 3) throw err
        await pause(500 * retries)
        return forward()
      })
      bytes += result.bytes
      accepted += result.accepted
      intakeSqlWrites += result.sqlWrites ?? 0
    }
  })
  await Promise.all(workers)
  const ingested = Date.now()
  check(accepted === (edit ? 1 : width * batches), 'wrong intake count')
  const writes = await Promise.all(lanes.map(({ ns }) => call(env.WRITERS, ns, 'publish', { ns, branch: 'main' })))
  const end = Date.now()
  check(writes.every(w => w.written && w.headBytes), 'incomplete publication')
  const reverse = globalIndex ? await reverseCheck(env, scopes, edit) : undefined
  const checked = []
  for (const lane of lanes) checked.push(await verify(env, lane, samples.get(lane.ns), edit))
  const total = key => writes.reduce((sum, w) => sum + w[key], 0)
  return { accepted, retries, bytes, intakeMs: ingested - start, publicationMs: end - ingested,
    ...(env.BUCKETS === 1 && { intakeSqlWrites, checkpointSqlWrites: total('sqlWrites') }),
    totalMs: end - start, publishedPerSec: Math.round(accepted * 1000 / (end - start)),
    parquetPuts: total('written'), parquetBytes: total('bytes'), headPuts: writes.length,
    headBytes: total('headBytes'), reverse, verified: checked }
}

export default {
  async fetch(request, env) {
    const auth = request.headers.get('Authorization')
    if (request.method !== 'POST' || !env.AUTH_HASH || !(Date.now() < env.EXPIRES) ||
      !auth || await digest(auth) !== env.AUTH_HASH) return new Response(null, { status: 403 })
    const path = new URL(request.url).pathname
    if (path === '/ready') {
      // The edge script can become reachable before its SQLite classes propagate.
      const size = await call(env.SOURCES, 'probe', 'probe', {})
      const mode = env.POLICY?.defaults?.reverseEdges
      return Response.json({ ready: Number.isFinite(size) && ['local', 'global'].includes(mode) &&
        (env.BUCKETS === 4 || (env.BUCKETS === 1 && mode === 'global')) })
    }
    if (path === '/clear') {
      const listed = await env.FILES.list({ limit: 300 })
      check(!listed.truncated && listed.objects.every(o => /^(reverse\/current\.json|heads\/[a-f0-9]{64}\.json|[a-f0-9]{64}\.parquet)$/.test(o.key)), 'unexpected keys')
      if (listed.objects.length) await env.FILES.delete(listed.objects.map(o => o.key))
      return Response.json({ deleted: listed.objects.length })
    }
    const args = /^\/(load|edit)\/(1|10|100)\/(1|4)$/.exec(path)
    if (!args) return new Response(null, { status: 404 })
    try {
      return Response.json({ colo: request.cf?.colo, ...await run(env, Number(args[2]), Number(args[3]), args[1] === 'edit') })
    } catch (err) {
      return Response.json({ error: String(err.message).slice(0, 180) }, { status: 500 })
    }
  },
}
