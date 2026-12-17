import { parquetReadObjects } from 'hyparquet'
import { Packed } from '../packed-projector.mjs'
import { digest, headKey, check } from '../shared.mjs'
import { syncReverse, backlinks } from '../reverse.mjs'
import { call, row } from './worker.mjs'
import { trials, followup } from './trials.mjs'
import { withReceipts } from './receipt.mjs'
export { Source } from './worker.mjs'

const target = 'https://schema.org.ai/Dataset'
const lanes = [0, 1, 2, 3]
const scope = (id, lane) => ({ ns: 'tune.invalid/' + id + '/' + lane, branch: 'main' })
const scopes = id => lanes.map(i => scope(id, i))
const source = i => 'tune-source-' + i
const batch = ({ id, width }, i) => ({ ns: scope(id, i % 4).ns, obj: 's' + i,
  first: 1, start: width * i, length: width, globalIndex: true })

// Every trial gets its own root. Parquet and source heads are content- or
// namespace-addressed. The storage and HTTP target are fixed by the controller.
function meter(env, id) {
  const resolve = key => key === 'reverse/current.json' ? 'reverse/' + id + '.json' : key
  const usage = { gets: 0, rangeGets: 0, responseBytes: 0, puts: 0, putBytes: 0 }
  return { usage,
    async get(key, opts) {
      const file = await env.FILES.get(resolve(key), opts)
      usage.gets++
      if (opts?.range) usage.rangeGets++
      usage.responseBytes += file?.range?.length ?? file?.size ?? 0
      return file
    },
    async put(key, val, opts) {
      const result = await env.FILES.put(resolve(key), val, opts)
      usage.puts++
      usage.putBytes += result?.size ?? 0
      return result
    },
  }
}

async function index(env, { id, parallel, commits }) {
  const files = meter(env, id)
  const input = commits ? await withReceipts(files, commits) : files
  const sync = await syncReverse(input, env.POLICY, {
    scopes: scopes(id), concurrency: parallel ? 4 : 1, coalesce: parallel,
  })
  check(sync.written === 1 && sync.scopes === 4 && files.usage.puts === 2, 'bad reverse head')
  return { ...files.usage, inlineBytes: input.bytes ?? 0 }
}

// Explicitly compare a DO reducer with the identical Worker code path.
export class Projector extends Packed {
  constructor(ctx, env) { super(ctx, env); this.env = env }
  async fetch(request) {
    if (new URL(request.url).pathname === '/index') return Response.json(await index(this.env, await request.json()))
    return super.fetch(request)
  }
}

async function commit(env, trial) {
  const { id, parallel, reducer, sources } = trial
  const start = Date.now()
  const writes = await Promise.all(scopes(id).map(s => call(env.WRITERS, s.ns, 'publish',
    { ...s, parallelPuts: parallel, includeReceipt: trial.inline })))
  const sourceDone = Date.now()
  const sum = k => writes.reduce((n, w) => n + w[k], 0)
  check(writes.every(w => w.headBytes && w.written === 2) && sum('through') === sources, 'bad publication')
  const job = trial.inline ? { ...trial, commits: writes } : trial
  const reads = reducer ? await call(env.WRITERS, 'reverse', 'index', job) : await index(env, job)
  return { publishMs: sourceDone - start, indexMs: Date.now() - sourceDone, checkpointWrites: sum('sqlWrites'),
    sourceGets: 4, sourcePuts: sum('written') + 4, sourceBytes: sum('bytes') + sum('headBytes'), index: reads }
}

async function send(env, trial, group) {
  const { callers, sources } = trial
  check(group >= 0 && group < callers, 'invalid group')
  const begin = Date.now()
  let next = group, accepted = 0, bytes = 0, writes = 0
  const timings = []
  const tasks = Array.from({ length: 8 }, async () => {
    while (next < sources) {
      const i = next
      next += callers
      const t = Date.now()
      const r = await call(env.SOURCES, source(i), 'append', batch(trial, i))
      timings.push(Date.now() - t)
      accepted += r.accepted
      bytes += r.bytes
      writes += r.sqlWrites
    }
  })
  await Promise.all(tasks)
  return { accepted, bytes, writes, timings, groupMs: Date.now() - begin }
}

async function verify(env, trial) {
  const { id, width, sources, parallel } = trial
  let docs = 0, edges = 0
  const files = meter(env, id)
  async function read(part) {
    const data = await (await files.get(part.name)).arrayBuffer()
    check(await digest(data) + '.parquet' === part.name, 'bad digest')
    return parquetReadObjects({ file: data })
  }
  // Check one lane at a time to bound live readback memory.
  for (const s of scopes(id)) {
    const root = await files.get(await headKey(s.ns, 'main'))
    const head = await root.json()
    const owners = new Set()
    for (let i = 0; i < sources; i++) if (batch(trial, i).ns === s.ns) owners.add('s' + i)
    check(head.writer === env.WRITERS.idFromName(s.ns).toString() && head.ns === s.ns &&
      head.branch === 'main' && head.packedThrough === owners.size && head.reverseEdges === 'global', 'wrong head')
    const expected = owners.size * width
    for (const { obj, gen, high, received } of head.streams) {
      check(owners.delete(obj) && high === width && received === high && gen === 1, 'bad watermark')
    }
    check(!owners.size, 'missing owner')
    const keys = new Set()
    let last = ''
    for (const doc of await read(head.docs[0])) {
      const n = Number(doc.id.split(':')[1]), i = Math.floor(n / width)
      const data = row(batch(trial, i), n % width)
      check(Number.isSafeInteger(n) && n >= 0 && n < sources * width && doc.id > last && s.ns === data.ns &&
        doc.ns === s.ns && doc.branch === 'main' && doc.id === data.id && doc.obj === data.obj && doc.type === data.type &&
        doc.data === data.data && doc.content === data.content && doc.h === data.h && doc.seq === data.seq &&
        doc.gen === 1 && !doc.deleted, 'wrong document')
      keys.add(doc.id)
      last = doc.id
      docs++
    }
    check(keys.size === expected, 'doc count')
    for (const edge of await read(head.rels[0])) {
      check(keys.delete(edge.id) && edge.ns === s.ns && edge.branch === 'main' && edge.ref === target &&
        edge.verb === 'near' && edge.dir === 'out' && !edge.deleted, 'wrong forward edge')
      edges++
    }
    check(!keys.size, 'missing edge')
  }
  const t = Date.now()
  const { rows, stats } = await backlinks(files, { sources: scopes(id), target, verb: 'near', coalesce: parallel,
    maxCoalescedBytes: trial.inline ? 256 * 1024 : 64 * 1024 })
  const lookupMs = Date.now() - t
  const seen = new Set()
  for (const edge of rows) {
    const n = Number(edge.ref.split(':')[1]), i = Math.floor(n / width)
    check(Number.isSafeInteger(n) && n >= 0 && n < sources * width && !seen.has(n) &&
      edge.ns === scope(id, i % 4).ns && edge.ref === 's' + i + ':' + n && edge.seq === n % width + 1 &&
      edge.branch === 'main' && edge.id === target && edge.dir === 'in' && edge.verb === 'near', 'wrong inverse')
    seen.add(n)
  }
  check(docs === sources * width && docs === edges && edges === seen.size &&
    stats.indexedScopes === 4 && stats.pendingFiles === 0, 'incomplete projection')
  return { rows: docs, edges, inverse: rows.length, lookupMs, ranges: stats.ranges, parquetBytes: stats.bytes }
}

export default {
  async fetch(request, env) {
    const auth = request.headers.get('Authorization')
    if (request.method !== 'POST' || !env.AUTH_HASH || !(Date.now() < env.EXPIRES) ||
      !auth || await digest(auth) !== env.AUTH_HASH) return new Response(null, { status: 403 })
    const path = new URL(request.url).pathname
    const colo = request.cf?.colo
    try {
      if (path === '/ready') {
        const size = await call(env.SOURCES, 'probe', 'probe', {})
        return Response.json({ ready: Number.isFinite(size) && env.POLICY.defaults.reverseEdges === 'global' })
      }
      if (path === '/clear') {
        const page = await env.FILES.list({ limit: 300 })
        check(!page.truncated && page.objects.every(o => /^(reverse\/[A-H][0-3]\.json|heads\/[a-f0-9]{64}\.json|[a-f0-9]{64}\.parquet)$/.test(o.key)), 'unexpected keys')
        if (page.objects.length) await env.FILES.delete(page.objects.map(o => o.key))
        return Response.json({ deleted: page.objects.length })
      }
      const warm = /^\/warm\/(\d)$/.exec(path)
      if (warm) {
        await Promise.all(Array.from({ length: 10 }, (_, j) => call(env.SOURCES, source(+warm[1] * 10 + j), 'touch', {})))
        return Response.json({ colo, ready: true })
      }
      const match = /^\/tune\/([A-H][0-3])\/(ready|send|commit|verify)(?:\/(\d))?$/.exec(path)
      const trial = match && (env.INLINE ? followup : trials).find(t => t.id === match[1])
      if (!trial) return new Response(null, { status: 404 })
      if (match[2] === 'ready') {
        const names = scopes(trial.id).map(s => s.ns)
        if (trial.reducer) names.push('reverse')
        await Promise.all(names.map(name => call(env.WRITERS, name, 'size', {})))
        return Response.json({ colo, ready: true })
      }
      const result = match[2] === 'send' ? await send(env, trial, +match[3]) :
        match[2] === 'commit' ? await commit(env, trial) : await verify(env, trial)
      return Response.json({ colo, ...result })
    } catch (error) {
      return Response.json({ error: String(error.message).slice(0, 180) }, { status: 500 })
    }
  },
}
