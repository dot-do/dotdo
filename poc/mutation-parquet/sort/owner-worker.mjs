import { check } from '../shared.mjs'
import baseline, { limits, order, Sort } from './worker.mjs'
export { Sorter } from './worker.mjs'

// Each source cut fits one page. In this fixture 90% of positions are in
// generation one, 10% in generation two. Verify the entire supplied vector.
function validateCut(rows, obj, { LOW, HIGH, WIDTH }) {
  check(/^s\d{3}$/.test(obj) && LOW <= obj && obj < HIGH, 'wrong owner range')
  check(rows.length === WIDTH && WIDTH <= limits.input, 'incomplete or oversized cut')
  const seen = new Set()
  for (const row of rows) {
    const { gen, seq } = row
    check(row.obj === obj && row.id.startsWith(obj + ':') && row.ns === 'sort.example' &&
      row.branch === 'main', 'wrong owner')
    const high = gen === 1 ? WIDTH * 0.9 : gen === 2 ? WIDTH * 0.1 : 0
    check(Number.isInteger(seq) && seq > 0 && seq <= high && !seen.has(gen + ':' + seq), 'invalid position')
    seen.add(gen + ':' + seq)
  }
}

export class Source {
  constructor(ctx, env) {
    this.sql = ctx.storage.sql
    this.env = env
    this.sql.exec('CREATE TABLE IF NOT EXISTS source (obj TEXT PRIMARY KEY, body TEXT) WITHOUT ROWID')
  }

  async fetch(request) {
    const obj = new URL(request.url).pathname.slice(1)
    if (request.method === 'POST') {
      const body = await request.text()
      validateCut(JSON.parse(body), obj, this.env)
      this.sql.exec('INSERT INTO source VALUES(?,?)', obj, body)
      return new Response(null)
    }
    const { body } = this.sql.exec('SELECT body FROM source WHERE obj=?', obj).one()
    return Response.json(JSON.parse(body).sort(order))
  }
}

async function* ordered(env, sql, tracker, remote) {
  const { LOW, HIGH, WIDTH, SOURCES } = env
  for (let i = Number(LOW.slice(1)); i < Number(HIGH.slice(1)); i++) {
    const obj = 's' + String(i).padStart(3, '0')
    let body
    if (remote) {
      const response = await SOURCES.getByName(obj).fetch('https://source/' + obj)
      check(response.ok, 'unavailable source')
      body = await response.text()
    } else {
      const [page] = sql.exec('SELECT body FROM inbox WHERE obj=?', obj)
      check(page, 'missing owner')
      body = page.body
    }
    const rows = JSON.parse(body)
    check(rows.length === WIDTH && rows.every(r => r.obj === obj && r.id.startsWith(obj + ':')), 'unexpected page')
    tracker.stats.inputPages++
    tracker.stats.inputBytes += body.length
    tracker.track(rows.length)
    yield remote ? rows : rows.sort(order)
    tracker.track(-rows.length)
  }
}

export class Concatenator {
  constructor(ctx, env) {
    this.sql = ctx.storage.sql
    this.env = env
    this.sql.exec('CREATE TABLE IF NOT EXISTS inbox (obj TEXT PRIMARY KEY, body TEXT) WITHOUT ROWID')
  }

  async fetch(request) {
    const mode = new URL(request.url).pathname.slice(1)
    if (mode === 'owner-stage') {
      const body = await request.text()
      check(body.length <= 1 << 20, 'oversized page')
      const rows = JSON.parse(body), obj = rows[0].obj
      validateCut(rows, obj, this.env)
      const res = await this.env.SOURCES.getByName(obj).fetch('https://source/' + obj, { method: 'POST', body })
      check(res.ok, 'source staging failed')
      this.sql.exec('INSERT INTO inbox VALUES(?,?)', obj, body)
      return Response.json(rows.length)
    }
    check(mode === 'owner-local' || mode === 'owner-rpc', 'invalid mode')
    const tracker = new Sort(this.sql)
    const pages = ordered(this.env, this.sql, tracker, mode === 'owner-rpc')
    return Response.json(await tracker.publish(this.env.FILES, mode, pages))
  }
}

export default {
  async fetch(request, env) {
    if (!new URL(request.url).pathname.startsWith('/owner-')) return baseline.fetch(request, env)
    try { return await env.WRITER.getByName('sort.example/main').fetch(request) }
    catch (err) { return new Response(err.message, { status: 400 }) }
  },
}
