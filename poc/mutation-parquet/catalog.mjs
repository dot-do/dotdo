import { bucket, check, digest, headKey } from './shared.mjs'

// "catalog" is the only reader-visible root. One private R2 partition per simulated machine.
// The coordinator receives descriptions and watermarks, never the document or edge batches.
export class Catalog {
  constructor(peers, ns, branch = 'main') {
    this.peers = peers
    this.ns = ns
    this.branch = branch
    this.files = peers[0].files
  }

  async key() {
    return 'catalog/' + await headKey(this.ns, this.branch)
  }

  async pin() {
    const root = await this.files.get(await this.key())
    check(root, 'no committed release')
    return root.json()
  }

  async publish(expected, mode = 'base') {
    check(['base', 'full', 'delta'].includes(mode), 'unknown publication mode')
    const { peers, ns, branch } = this
    const key = await this.key()
    const old = await this.files.get(key)
    const previous = old && await old.json()
    const streams = new Map(expected)
    check(streams.size && streams.size === expected.length, 'ambiguous source list')
    const active = new Set(expected.map(([obj]) => bucket(obj, peers.length)))
    const parts = await Promise.all(peers.map((p, lane) => active.has(lane)
      ? p.pin(ns, branch) : { ns, branch, buckets: 1, streams: [], docs: {}, rels: {} }))
    // A shared index or scan policy already answers incoming reads at the
    // storage layer. Never build a redundant per-namespace target copy.
    if (parts.some(p => p.reverseEdges === 'global' || p.reverseEdges === false)) mode = 'base'
    for (const [lane, part] of parts.entries()) {
      check(part.ns === ns && part.branch === branch, 'wrong scope')
      for (const { obj, gen, high, received } of part.streams) {
        check(bucket(obj, peers.length) === lane && gen === 1 && received === high && streams.get(obj) === high,
          'wrong owner or incomplete source')
        streams.delete(obj)
      }
    }
    check(!streams.size, 'missing source')
    // Fixed source placement in this experiment. Repartitioning needs its own fenced handoff.
    if (previous) {
      check(previous.parts.length === parts.length, 'layout change')
      const heads = new Map(expected)
      for (const { streams } of previous.parts) {
        for (const { obj, high } of streams) check(heads.get(obj) >= high, 'source regression')
      }
    }
    const priorHeads = new Map(previous?.parts.flatMap(p => p.streams.map(s => [s.obj, s.high])) ?? [])
    const incremental = mode === 'delta' && previous?.reverse && previous.reverse.length < 5 &&
      expected.every(([obj, high]) => high - (priorHeads.get(obj) ?? 0) <= 500)
    const job = await digest(JSON.stringify([parts, incremental ? previous.job : 'full']))
    const root = { ns, branch, parts, job }
    let shuffle
    if (mode !== 'base') {
      const spec = { ns, branch, lanes: peers.length }
      const packets = await Promise.all(peers.map((p, source) => {
        const task = { ...spec, job, source }
        if (!incremental) return p.scatter({ ...task, snapshot: parts[source] })
        const intervals = parts[source].streams.map(({ obj, high }) => ({ obj, high, after: priorHeads.get(obj) ?? 0 }))
          .filter(s => s.after < s.high)
        return intervals.length ? p.delta({ ...task, intervals }) : { rows: 0, bytes: 0, targets: [] }
      }))
      const run = await Promise.all(peers.map((p, lane) => {
        const senders = packets.flatMap((packet, i) => packet.targets.includes(lane) ? [i] : [])
        return senders.length ? p.seal(job, { ...spec, senders }) : null
      }))
      const rows = packets.reduce((n, p) => n + p.rows, 0)
      check(rows === run.reduce((n, p) => n + (p?.rows ?? 0), 0), 'reverse count mismatch')
      root.reverse = incremental ? [...previous.reverse, ...(rows ? [run] : [])] : [run]
      shuffle = { rows, bytes: packets.reduce((n, p) => n + p.bytes, 0),
        packets: packets.reduce((n, p) => n + p.targets.length, 0),
        parquetBytes: run.reduce((n, p) => n + (p?.size ?? 0), 0) }
    }
    const onlyIf = old ? { etagMatches: old.etag } : { etagDoesNotMatch: '*' }
    const result = await this.files.put(key, JSON.stringify(root), { onlyIf })
    check(result, 'stale publisher')
    return { headBytes: result.size, shuffle }
  }

  // A logical namespace can span private R2 partitions in the local simulation.
  // Pin each participant to the catalog, even if it has already advanced.
  async backlinks(pin, query) {
    const { ns, branch, peers } = this
    check(pin.ns === ns && pin.branch === branch && pin.parts.length === peers.length, 'wrong catalog')
    const responses = await Promise.all(pin.parts.flatMap((part, i) => part.streams.length
      ? [peers[i].backlinks({ ...query, sources: [{ ns, branch }] }, [part])] : []))
    const rows = responses.flatMap(r => r.rows)
    const stats = { writers: responses.length }
    for (const { stats: counts } of responses) {
      for (const [field, n] of Object.entries(counts)) stats[field] = (stats[field] ?? 0) + n
    }
    check(rows.length <= 16384 && stats.bytes <= (query.maxBytes ?? 8 << 20) &&
      stats.ranges <= 256, 'combined read budget exceeded')
    return { rows, stats }
  }

  // Source-prefixed IDs route point/outbound reads. Unqualified inverse lookups
  // either visit each source shard or one independently partitioned reverse file.
  async query(pin, table, where, columns, useIndex = true) {
    const { ns, branch, peers } = this
    check(pin.ns === ns && pin.branch === branch && pin.parts.length === peers.length, 'wrong catalog')
    const incoming = table === 'rels' && where.dir === 'in'
    const indexed = incoming && useIndex && pin.reverse && where.id
    const src = where.id?.split(':')[0]
    const lane = bucket((indexed ? where.id : src) ?? '', peers.length)
    const routed = indexed || (where.id && (table === 'docs' || where.dir === 'out'))
    const runs = indexed && pin.reverse.map(run => run[lane]).filter(Boolean)
    const merge = runs && runs.length > 1
    const fields = merge && columns ? [...new Set([...columns, 'verb', 'ref', 'deleted'])] : columns
    const found = runs
      ? await Promise.all(runs.map(file => peers[lane].read({ ns, branch, table, where,
          columns: fields, includeDeleted: merge, snapshot: { ns, branch, buckets: 1, rels: [file] } })))
      : await Promise.all(pin.parts.flatMap((snapshot, i) => routed && i !== lane ? [] :
          [peers[i].read({ ns, branch, table, where, columns, snapshot })]))
    const stats = { writers: routed ? 1 : found.length }
    for (const key of ['files', 'groups', 'selected', 'ranges', 'bytes']) {
      stats[key] = found.reduce((n, r) => n + r.stats[key], 0)
    }
    let rows = found.flatMap(r => r.rows)
    if (merge) {
      // Each run covers a later, contiguous interval of the same immutable source logs.
      // Do not filter out deletes until the newest entry per (verb,ref) has won.
      const latest = new Map(rows.map(row => [JSON.stringify([row.verb, row.ref]), row]))
      rows = [...latest.values()].filter(row => !row.deleted)
      if (columns) rows = rows.map(row => Object.fromEntries(columns.map(k => [k, row[k]])))
    }
    return { rows, stats }
  }
}
