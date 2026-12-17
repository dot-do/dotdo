import { backlinks, pinSources, querySnapshot, syncReverse } from './reverse.mjs'
import { ranges } from './reader.mjs'
import { normalizePolicy } from './policy.mjs'
import { check, headKey } from './shared.mjs'
import { scatter } from './bulk.mjs'
export { Source, Reverse } from './bulk.mjs'
export { Mapper } from './mapreduce.mjs'
export { Projector } from './projector.mjs'
export { Packed } from './packed-projector.mjs'

// Local test harness only. No authentication, public routes or deployment configuration.
async function handle(request, env) {
  const { pathname, searchParams } = new URL(request.url)
  const writer = searchParams.get('writer')
  if (pathname === '/pin-sources') return Response.json(await pinSources(env.FILES, await request.json()))
  if (pathname === '/backlinks') {
    const { query, snapshot } = await request.json()
    return Response.json(await backlinks(env.FILES, query, snapshot))
  }
  if (pathname === '/index') return Response.json(await syncReverse(env.FILES, normalizePolicy(env.POLICY), await request.json()))
  if (pathname === '/produce') return env.SOURCES.getByName(searchParams.get('source')).fetch(request)
  if (pathname === '/reduce') return env.REVERSE.getByName(writer).fetch(request)
  if (pathname === '/map') return env.MAPS.getByName(writer).fetch(request)
  if (pathname === '/delta') {
    const task = await request.json()
    const latest = new Map()
    for (const { obj, after, high } of task.intervals) {
      const owner = JSON.stringify([task.ns, task.branch, obj])
      const log = await env.SOURCES.getByName(owner).fetch('https://source/changes', {
        method: 'POST', body: JSON.stringify({ after, high }),
      })
      check(log.ok, 'source log unavailable')
      for (const edge of await log.json()) {
        // Source intervals are in order. Keep just the final operation for a key.
        latest.set(JSON.stringify([edge.id, edge.verb, edge.ref]), edge)
      }
    }
    return Response.json(await scatter(env, { ...task, rows: [...latest.values()] }))
  }
  if (pathname === '/read' || pathname === '/scatter') {
    const query = await request.json()
    const root = query.snapshot ? null : await env.FILES.get(await headKey(query.ns, query.branch ?? 'main'))
    check(root || query.snapshot, 'no published namespace')
    const snapshot = query.snapshot ?? await root.json()
    const result = await querySnapshot(env.FILES, snapshot, ranges(env.FILES), query)
    if (pathname === '/scatter') return Response.json(await scatter(env, { ...query, rows: result.rows }))
    result.stats.headBytes = root?.size ?? 0
    return Response.json(result)
  }
  const stub = env.WRITERS.getByName(writer)
  return stub.fetch(request)
}

export default {
  async fetch(request, env) {
    try {
      return await handle(request, env)
    } catch (err) {
      return Response.json({ error: err.message }, { status: 400 })
    }
  },
}
