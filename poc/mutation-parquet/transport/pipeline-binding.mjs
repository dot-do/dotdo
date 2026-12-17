import { event } from './k2-fixture.mjs'

// No caller-provided events, stream IDs or load sizes.
export default {
  async fetch(request, env) {
    const route = new URL(request.url).pathname
    const setup = { '/serial': [1, 1], '/parallel': [1, 4], '/sharded': [4, 4] }[route]
    if (!setup) return new Response(null, { status: 404 })
    const [streams, lanes] = setup
    const width = env.WIDTH === 500 ? 500 : 100
    const requestMs = [], t0 = Date.now()
    let attempted = 0, accepted = 0, errors = 0
    await Promise.all(Array.from({ length: lanes }, async (_, lane) => {
      for (let b = lane; b < 5000 / width && !errors; b += lanes) {
        const sentMs = Date.now()
        const rows = Array.from({ length: width }, (_, i) => event(b * width + i, sentMs))
        const target = env['STREAM' + b % streams]
        attempted += rows.length
        const start = Date.now()
        try { await target.send(rows) }
        catch { errors++; break }
        requestMs.push(Date.now() - start)
        accepted += rows.length
      }
    }))
    const elapsedMs = Date.now() - t0
    const sorted = [...requestMs].sort((a, b) => a - b)
    return Response.json({ streams, lanes, colo: request.cf.colo, attempted, accepted, errors, elapsedMs,
      rowsPerSecThroughResponse: accepted === 5000 && elapsedMs ? Math.round(1000 * accepted / elapsedMs) : null,
      requestP50Ms: sorted[Math.ceil(sorted.length * 0.5) - 1],
      requestP99Ms: sorted[Math.ceil(sorted.length * 0.99) - 1], requestMs })
  },
}
