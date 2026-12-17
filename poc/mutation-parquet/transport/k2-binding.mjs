// Deployed only behind the expiring authenticated Worker in pipeline-worker.mjs.
import { event } from './k2-fixture.mjs'

const width = typeof K2_BATCH_WIDTH === 'undefined' ? 100 : K2_BATCH_WIDTH
if (width !== 100 && width !== 500) throw Error('Unexpected K2 batch width')

export default {
  async fetch(request, env) {
    const match = /^\/(1|4)\/(1|4)$/.exec(new URL(request.url).pathname)
    if (!match || match[1] > match[2]) return new Response(null, { status: 404 })
    const streams = Number(match[1]), lanes = Number(match[2])
    const encoder = new TextEncoder(), timings = []
    let failure
    const start = Date.now()
    await Promise.all(Array.from({ length: lanes }, async (_, lane) => {
      for (let b = lane; b < 5000 / width && !failure; b += lanes) {
        const sentMs = Date.now()
        const records = Array.from({ length: width }, (_, i) => ({
          content: encoder.encode(JSON.stringify(event(b * width + i, sentMs))),
        }))
        const before = Date.now()
        try {
          const result = await env['STREAM' + (b % streams)].send(records)
          if (result?.success !== true) {
            failure = { code: Number(result?.error?.code), retryable: result?.error?.retryable === true }
          } else timings.push(Date.now() - before)
        } catch { failure = { thrown: true } }
      }
    }))
    const elapsedMs = Date.now() - start
    timings.sort((a, b) => a - b)
    const q = p => timings[Math.ceil(timings.length * p) - 1]
    const accepted = timings.length * width
    return Response.json({ colo: request.cf?.colo, streams, lanes, width, accepted, elapsedMs, failure,
      acceptedPerSec: Math.round(accepted * 1000 / elapsedMs),
      sendMs: { samples: timings.length, p50: q(.5), p95: q(.95), p99: q(.99), max: q(1) } })
  },
}
