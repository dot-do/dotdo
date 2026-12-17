import { DurableObject } from 'cloudflare:workers'
import { event } from '../transport/k2-fixture.mjs'
import { digest } from '../shared.mjs'

export class Probe extends DurableObject {
  async seed(count) {
    const storage = this.ctx.storage
    const sql = storage.sql
    const data = []
    let commits = 0, reads = 0
    const run = (...args) => {
      const cursor = sql.exec(...args)
      cursor.toArray()
      commits += cursor.rowsWritten
      reads += cursor.rowsRead
    }
    run('CREATE TABLE changes (pos INTEGER PRIMARY KEY, payload TEXT NOT NULL)')
    for (let i = 0; i < count; i += 40) {
      const batch = []
      for (let n = i; n < Math.min(i+40,count); n++) {
        const row = JSON.stringify(event(n, 1797515000000))
        data.push(row)
        batch.push(n, row)
      }
      run('INSERT INTO changes VALUES ' + Array(batch.length / 2).fill('(?,?)').join(','), ...batch)
      if ((i + 40) % 400 === 0) await storage.sync()
    }
    const bookmark = await storage.getCurrentBookmark()
    return { count, hash: await digest(data.join('\n')), bookmark, reads, commits, at: Date.now() }
  }
}

export default { async fetch(request, env) {
  if (new URL(request.url).pathname !== '/seed') return new Response(null, { status: 404 })
  const out = await Promise.all([200,2000,10000,2000,2000,2000,2000,2000].map(async (count,i) => {
    const name = 'sample-' + i
    try {
      return { name, id:env.PROBES.idFromName(name).toString(), ...await env.PROBES.getByName(name).seed(count) }
    } catch (e) {
      return { name, issue: String(e.message).replace(/[A-Za-z0-9_-]{25,}/g,'…').slice(0,120) }
    }
  }))
  return Response.json({ out })
} }
