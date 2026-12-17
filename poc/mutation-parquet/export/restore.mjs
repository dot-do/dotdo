import { DurableObject } from 'cloudflare:workers'

export class Probe extends DurableObject {
  async fetch(request) {
    const sql = this.ctx.storage.sql
    const path = new URL(request.url).pathname
    if (path === '/bootstrap' || path === '/replay') {
      sql.exec('CREATE TABLE IF NOT EXISTS changes(pos INTEGER PRIMARY KEY, payload TEXT NOT NULL)')
      const rows = await request.json()
      this.ctx.storage.transactionSync(() => {
        for (const [pos, payload] of rows) sql.exec('INSERT INTO changes VALUES (?,?)', pos, payload)
      })
      await this.ctx.storage.sync()
      return Response.json({ inserted: rows.length })
    }
    if (path === '/append') {
      const { pos, payload } = await request.json()
      sql.exec('INSERT INTO changes VALUES (?,?)', pos, payload)
      await this.ctx.storage.sync()
    }
    const rows = []
    for (const { pos, payload } of sql.exec('SELECT pos, payload FROM changes ORDER BY pos')) {
      if (pos !== rows.length) throw Error('Non-contiguous rows')
      rows.push(payload)
    }
    const bytes = new TextEncoder().encode(rows.join('\n'))
    const digest = await crypto.subtle.digest('SHA-256', bytes)
    const hash = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2,'0')).join('')
    return Response.json({ count: rows.length, hash })
  }
}

export default {
  fetch(request, env) {
    const logical = new URL(request.url).pathname.startsWith('/replay')
    return env.PROBES.getByName(logical ? 'logical-test' : 'physical-test').fetch(request)
  },
}
