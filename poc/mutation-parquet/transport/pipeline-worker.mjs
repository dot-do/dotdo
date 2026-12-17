// Shared one-use controller for authenticated, fixed-size transport trials.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'
import { digest } from '../shared.mjs'
import { retry, temporaryWorker } from '../hosted/temporary-worker.mjs'

const gate = `
import trial from './trial.mjs'
export default { async fetch(request, env) {
  const bytes = new TextEncoder().encode(request.headers.get('authorization') || '')
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  const hex = Array.from(hash, n => n.toString(16).padStart(2,'0')).join('')
  if (request.method !== 'POST' || Date.now() >= env.EXPIRES || hex !== env.AUTH_HASH) {
    return new Response(null, { status: 403 })
  }
  if (new URL(request.url).pathname === '/ready') return Response.json({ ready: true })
  return trial.fetch(request, env)
} }
`

export async function withWorker({ account, token, bindings, script, cleanup, settleMs = 0, sqliteProbe = false, mobility = false }, run) {
  assert(await digest(account) === '8646c1593d4c9231e9c550befb9fd152b955ea1ca153c63fb08a8e7ddb62ceff')
  assert(bindings.every(b => !['AUTH_HASH','EXPIRES'].includes(b.name)))
  const name = 'pq-transport-' + randomBytes(10).toString('hex')
  const worker = await temporaryWorker({ account, token, name })
  const { bearer, marker, origin, namespaces } = worker
  if (sqliteProbe) assert.equal((await namespaces()).length, 0)
  let attempts = 0
  async function post(route, anonymous = false, command) {
    assert(++attempts <= (mobility ? 60 : 20) && /^\/[a-z0-9/-]+$/.test(route), 'Unexpected request')
    const payload = command === undefined ? undefined : JSON.stringify(command)
    assert(!payload || (mobility && sqliteProbe && route === '/apply' && Buffer.byteLength(payload) <= 524288))
    const start = Date.now()
    const r = await fetch(origin + route, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(mobility ? 16000 : 90000),
      body: payload, headers: anonymous ? {} : { authorization: bearer, ...(payload && { 'content-type': 'application/json' }) } })
    if (anonymous) return r.status
    const data = await r.json().catch(() => null)
    if (!r.ok || !data) throw Error('Worker invocation HTTP ' + r.status)
    return { ...data, clientMs: Date.now() - start }
  }
  const upload = new FormData()
  upload.set('metadata', JSON.stringify({
    ...(sqliteProbe && { migrations: { new_tag: 'v1', steps: [{ new_sqlite_classes: ['Probe'] }] } }),
    main_module: 'index.mjs', compatibility_date: '2026-07-01', limits: { cpu_ms: 10000 },
    observability: { enabled: false }, bindings: [...bindings,
      marker,
      { name: 'EXPIRES', type: 'json', json: Date.now() + 600000 }],
  }))
  const entry = sqliteProbe ? gate + "\nexport { Probe } from './trial.mjs'" : gate
  for (const [key, text] of [['index.mjs', entry], ['trial.mjs', script]]) {
    upload.set(key, new Blob([text], { type: 'application/javascript+module' }), key)
  }
  console.error('Temporary Worker', name)
  try {
    await worker.deploy(upload)
    if (settleMs) await pause(settleMs)
    await retry(async () => assert((await post('/ready')).ready), 10)
    cleanup.unauthorizedStatus = await post('/ready', true)
    assert.equal(cleanup.unauthorizedStatus, 403)
    let namespace
    if (sqliteProbe) {
      const active = await namespaces()
      assert(active.length === 1 && active[0].use_sqlite && /^[a-f0-9]{32}$/.test(active[0].id))
      namespace = active[0].id
    }
    return await run((route, command) => post(route, false, command), namespace)
  } finally {
    cleanup.requests = attempts
    await worker.remove(cleanup)
    if (sqliteProbe && cleanup.workerAbsent) {
      await retry(async () => assert.equal((await namespaces()).length, 0))
      cleanup.classesAbsent = true
    }
  }
}
