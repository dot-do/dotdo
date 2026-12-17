import { build } from 'esbuild'
import { Miniflare } from 'miniflare'
import { setTimeout as wait } from 'node:timers/promises'
import assert from 'node:assert/strict'

export async function start() {
  const bundle = await build({ absWorkingDir: import.meta.dirname, entryPoints: ['worker.mjs'], bundle: true,
    format: 'esm', write: false, target: 'es2022', external: ['cloudflare:workers'] })
  const mf = new Miniflare({
    host: '127.0.0.1', port: 0, cf: false, modules: true, compatibilityDate: '2026-07-01',
    script: bundle.outputFiles[0].text, durableObjects: {
      SENDERS: { className: 'Sender', useSQLite: true },
      RECEIVERS: { className: 'Receiver', useSQLite: true },
    },
  })
  return {
    dispose: () => mf.dispose(),
    async call(path, args) {
      const result = await mf.dispatchFetch('http://local.test/' + path, { method: 'POST', body: JSON.stringify(args) })
      if (!result.ok) throw Error(await result.text())
      return result.json()
    },
  }
}

export async function trial(app, mode, width, batches, pauseMs, name = mode + '-' + width) {
  const run = { name, mode, width, first: 1, count: batches }
  let upgrades = 0, active = 0
  try {
    const requests = pauseMs ? batches : 1
    for (let i = 0; i < requests; i++) {
      if (i) await wait(pauseMs)
      const t0 = performance.now()
      const result = await app.call('relay', { ...run, first: i + 1, count: batches / requests })
      active += performance.now() - t0
      assert.equal(result.replays, 0)
      upgrades += result.upgrades
    }
    const { boot, ...checked } = await app.call('verify', run)
    assert.equal(checked.sockets, mode === 'socket' ? 1 : 0)
    assert.equal(upgrades, checked.sockets)
    const framing = Array.from({ length: batches }, (_, i) => String(i + 1).length + width).reduce((a,b) => a+b)
    assert.equal(checked.bytes, width * batches * 700 + framing)
    return { mode, width, ...checked, upgrades, requests, pauseMs, activeMs: +active.toFixed(2) }
  } finally { await app.call('close', run) }
}

// Miniflare can exercise the API. Reconstruction is an observation, never a
// precondition for correct delivery or a basis for hosted billing estimates.
export async function idle(app, idleMs) {
  const args = { name: 'idle', mode: 'socket', width: 1, count: 1, first: 1 }
  try {
    await app.call('relay', args)
    const before = await app.call('verify', args)
    await wait(idleMs)
    const second = await app.call('relay', { ...args, first: 2 })
    const after = await app.call('verify', { ...args, count: 2 })
    return { idleMs, sameSocket: second.upgrades === 0, receiverReconstructed: before.boot !== after.boot, rows: after.rows }
  } finally { await app.call('close', args) }
}

if (import.meta.main) {
  const app = await start()
  try {
    for (const mode of ['rpc', 'socket']) await trial(app, mode, 1, 1, 0, mode + '-warm')
    const results = []
    for (const [width, batches, pause] of [[1, 20, 50], [100, 50, 0], [500, 10, 0]]) {
      for (const mode of ['rpc', 'socket']) results.push(await trial(app, mode, width, batches, pause))
    }
    const probe = process.argv.includes('--idle') ? await idle(app, 12500) : undefined
    console.log(JSON.stringify({ results, probe }, null, 2))
  } finally { await app.dispose() }
}
