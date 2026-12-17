import { segments, select } from './reader.mjs'
import { check } from './shared.mjs'

function add(a, b) {
  check(Number.isSafeInteger(b) && Number.isSafeInteger(a + b), 'missing or unsafe integer')
  return a + b
}

// A newer snapshot can reuse the same base. Bind the partial to every run in order.
function identity(part) {
  return part.deltas?.length ? JSON.stringify(segments(part).map(file => file.name)) : part.name
}

// Only the coordinator opens heads. A mapper gets one pinned docs partition.
export class Mapper {
  constructor(ctx, env) {
    this.env = env
  }

  async fetch(request) {
    const { ns, branch, part, status } = await request.json()
    const where = status === undefined ? {} : { status }
    const pin = { ns, branch, buckets: 1, docs: [part] }
    const { rows, stats } = await select(pin, async (file, offset, length) => {
      const object = await this.env.FILES.get(file.name, {
        range: { offset, length }, onlyIf: { etagMatches: file.etag },
      })
      check(object?.body && object.etag === file.etag && object.size === file.size &&
        object.range?.offset === offset && object.range.length === length, 'missing or changed map segment')
      return object.arrayBuffer()
    }, { ns, branch, where, columns: ['count'] })
    const sum = rows.reduce((total, row) => add(total, row.count), 0)
    const { bytes, ranges, selected, groups } = stats
    return Response.json({ name: identity(part), rows: rows.length, sum, bytes, ranges, selected, groups })
  }
}

function directory(jobs) {
  const parts = new Map(), bases = new Set()
  for (const { part } of jobs) {
    const files = segments(part)
    check(files.every(file => file.name) && !bases.has(part.name), 'missing or duplicate segment name')
    bases.add(part.name)
    const bound = field => files.reduce((n, file) => add(n, file[field]), 0)
    parts.set(identity(part), { files: files.length, rows: bound('rows'), size: bound('size'), footer: bound('footer') })
  }
  return parts
}

export function combine(jobs, results) {
  const pending = directory(jobs)
  const total = { rows: 0, sum: 0, bytes: 0, ranges: 0, selected: 0, groups: 0 }
  for (const result of results) {
    const part = pending.get(result?.name)
    check(part, 'unexpected or duplicate map result')
    pending.delete(result.name)
    const { rows, sum, bytes, ranges, selected, groups } = result
    check(rows >= 0 && rows <= part.rows && (rows > 0 || sum === 0), 'invalid map row count')
    check(groups >= part.files && selected >= 0 && selected <= groups && (selected || !rows), 'invalid group count')
    check(bytes >= part.footer && bytes <= part.size && ranges >= part.files, 'invalid map I/O')
    for (const field of Object.keys(total)) total[field] = add(total[field], result[field])
  }
  check(!pending.size, 'missing map result')
  return total
}

// Each lane owns at most one request. Preserve job order for deterministic reduction.
export async function rollup(jobs, lanes, status) {
  check(lanes.length > 0 && lanes.every(lane => typeof lane === 'function'), 'missing map lanes')
  const pinned = structuredClone(jobs)
  directory(pinned)
  const results = []
  let next = 0
  await Promise.all(lanes.map(async lane => {
    while (next < pinned.length) {
      const index = next++
      const result = await lane({ ...pinned[index], status })
      check(result?.name === identity(pinned[index].part), 'wrong map result')
      results[index] = result
    }
  }))
  return combine(pinned, results)
}
