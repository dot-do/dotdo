import { bucket, check, digest } from './shared.mjs'
import { encode, putSegment, validate } from './projector.mjs'

// One real SQLite DO per source. Its append-only batches stand in for committed
// application mutations. The client retries failed sends with the same batch.
export class Source {
  constructor(ctx, env) {
    this.ctx = ctx
    this.env = env
    this.sql = ctx.storage.sql
    this.sql.exec('CREATE TABLE IF NOT EXISTS ids (id TEXT PRIMARY KEY, type TEXT)')
    this.sql.exec('CREATE TABLE IF NOT EXISTS log (first INTEGER PRIMARY KEY, last INTEGER, body TEXT)')
  }

  async fetch(request) {
    const url = new URL(request.url)
    if (url.pathname === '/changes') {
      const { after, high } = await request.json()
      check(high - after <= 500, 'page larger source intervals')
      let afterCursor = after
      const rows = []
      for (const { body } of this.sql.exec('SELECT body FROM log WHERE last>? AND first<=? ORDER BY first', after, high)) {
        for (const r of JSON.parse(body)) {
          if (r.seq <= after || r.seq > high) continue
          check(r.seq === ++afterCursor, 'gap in source log')
          for (const { verb, ref, deleted } of r.rels) {
            rows.push({ id: r.id, type: r.type, gen: r.gen, seq: r.seq, verb, ref, deleted })
          }
        }
      }
      check(afterCursor === high, 'source log incomplete')
      return Response.json(rows)
    }
    const rows = await request.json()
    check(Array.isArray(rows) && rows.length > 0 && rows.length <= 500, 'invalid source batch')
    for (const row of rows) validate(row)
    const { obj, ns, branch, seq } = rows[0]
    check(branch && !obj.includes(':') && rows.every((r, i) => r.obj === obj && r.ns === ns &&
      r.branch === branch && r.gen === 1 && r.seq === seq + i && r.id.startsWith(obj + ':')), 'invalid source batch')
    const body = JSON.stringify(rows)
    const [previous] = this.sql.exec('SELECT body FROM log WHERE first=?', seq)
    if (previous) check(previous.body === body, 'source replay conflict')
    else this.ctx.storage.transactionSync(() => {
      check(this.sql.exec('SELECT coalesce((SELECT last FROM log ORDER BY first DESC LIMIT 1),0) + 1 AS next').one().next === seq, 'source gap')
      for (const { id, type } of rows) {
        const [known] = this.sql.exec('SELECT type FROM ids WHERE id=?', id)
        if (!known) this.sql.exec('INSERT INTO ids VALUES (?,?)', id, type)
        else check(known.type === type, 'ambiguous source id')
      }
      this.sql.exec('INSERT INTO log VALUES (?,?,?)', seq, rows.at(-1).seq, body)
    })
    const writer = url.searchParams.get('writer')
    return this.env.WRITERS.getByName(writer).fetch('https://writer/ingest', { method: 'POST', body })
  }
}

// Map outgoing rows into packets. Only the destination reducer builds the inverse index.
// The local peer binding transports packets between independent workerd processes.
export async function scatter(env, { rows, job, source, lanes }) {
  const packets = Array.from({ length: lanes }, () => [])
  for (const { id, ref, type, verb, gen, seq, deleted } of rows) {
    packets[bucket(ref, lanes)].push([ref, verb, id, type, gen, seq, deleted])
  }
  const sizes = await Promise.all(packets.map(async (edges, lane) => {
    if (!edges.length) return 0
    const body = JSON.stringify({ source, edges })
    const response = await env.PEERS.fetch('https://peers/' + lane + '/' + job, { method: 'POST', body })
    check(response.ok, 'shuffle failed: ' + await response.text())
    return new TextEncoder().encode(body).length
  }))
  return { bytes: sizes.reduce((a, b) => a + b), rows: rows.length, targets: sizes.flatMap((n, i) => n ? [i] : []) }
}

// A new, isolated reducer identity per (pinned release, destination lane).
export class Reverse {
  constructor(ctx, env) {
    this.ctx = ctx
    this.env = env
    this.sql = ctx.storage.sql
    this.sql.exec(`CREATE TABLE IF NOT EXISTS receipts (source INTEGER PRIMARY KEY, hash TEXT);
      CREATE TABLE IF NOT EXISTS edges (id TEXT, verb TEXT, ref TEXT, type TEXT, gen INTEGER,
        seq INTEGER, deleted INTEGER, PRIMARY KEY(id, verb, ref));`)
  }

  async fetch(request) {
    const { source, edges, senders, ns, branch } = await request.json()
    if (edges) {
      const hash = await digest(JSON.stringify(edges))
      this.ctx.storage.transactionSync(() => {
        const [prior] = this.sql.exec('SELECT hash FROM receipts WHERE source=?', source)
        if (prior) return check(prior.hash === hash, 'conflicting map output')
        for (const edge of edges) this.sql.exec('INSERT INTO edges VALUES (?,?,?,?,?,?,?)', ...edge)
        this.sql.exec('INSERT INTO receipts VALUES (?,?)', source, hash)
      })
      return Response.json({ received: edges.length })
    }
    const all = this.sql.exec('SELECT source FROM receipts ORDER BY source').toArray()
    check(all.length === senders.length && all.every((r, i) => r.source === senders[i]), 'incomplete shuffle')
    const rows = this.sql.exec(`SELECT ? AS ns, ? AS branch, 'in' AS dir, * FROM edges ORDER BY id,verb,ref LIMIT 16385`, ns, branch).toArray()
    check(rows.length <= 16384, 'split oversized reverse partition')
    return Response.json(rows.length ? await putSegment(this.env.FILES, encode(rows), rows.length) : null)
  }
}
