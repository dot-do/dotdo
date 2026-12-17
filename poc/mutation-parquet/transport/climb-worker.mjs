import { event } from './k2-fixture.mjs'

// Full waves per condition. Validation always sends 72k, including for the slowest choice.
export const configs = [[500, 4, 12000], [3000, 1, 12000], [1500, 6, 9000], [3000, 4, 12000],
  [4000, 6, 24000], [1500, 4, 12000], [3000, 6, 18000]]
const warmup = [500, 4, 2000]
const roundRows = configs.reduce((sum, c) => sum + c[2], 0)
const confirmRows = 72000
export const totalRows = warmup[2] + 2 * roundRows + confirmRows

export function plan(path) {
  if (path === '/warmup') return { offset: 0, jobs: [warmup] }
  if (path === '/forward') return { offset: warmup[2], jobs: configs }
  if (path === '/reverse') return { offset: warmup[2] + roundRows, jobs: configs.toReversed() }
  const i = /^\/confirm\/(\d+)$/.exec(path)?.[1]
  if (configs[i]) return { offset: totalRows - confirmRows, jobs: [[...configs[i].slice(0, 2), confirmRows]] }
}

async function measure(stream, [width, lanes, rows], offset) {
  const began = Date.now()
  let pending = 0, peak = 0, accepted = 0, failed = 0
  const batches = []
  await Promise.all(Array.from({ length: lanes }, async (_, lane) => {
    for (let batch = lane; batch < rows / width && !failed; batch += lanes) {
      const time = Date.now()
      const records = Array.from({ length: width }, (_, i) => {
        // Flatten each fixture's string fragments before building the next row.
        const text = JSON.stringify(event(offset + batch * width + i, time))
        if (text.length !== 700) throw Error('Wrong fixture size')
        return JSON.parse(text)
      })
      const start = Date.now()
      peak = Math.max(peak, ++pending)
      let ok = false
      try {
        await stream.send(records)
        accepted += width
        ok = true
      } catch { failed++ }
      pending--
      batches.push({ batch, lane, startMs: start - began, ms: Date.now() - start, ok })
    }
  }))
  const elapsedMs = Date.now() - began
  return { width, lanes, rows, peak, accepted, failed, elapsedMs,
    rowsPerSec: !failed && elapsedMs ? Math.round(1000 * accepted / elapsedMs) : null, batches }
}

export default {
  async fetch(request, env) {
    const job = plan(new URL(request.url).pathname)
    if (!job) return new Response(null, { status: 404 })
    const runs = []
    for (const spec of job.jobs) {
      const result = await measure(env.STREAM, spec, job.offset)
      runs.push(result)
      if (result.failed) break
      job.offset += spec[2]
    }
    return Response.json({ colo: request.cf?.colo, runs })
  },
}
