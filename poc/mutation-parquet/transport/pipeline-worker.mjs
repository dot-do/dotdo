// Shared one-use controller for authenticated, fixed-size transport trials.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'
import { digest } from '../shared.mjs'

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

export async function retry(fn, attempts = 6, wait = pause) {
  for (let i = 1; ; i++) {
    try { return await fn() }
    catch (e) { if (i >= attempts) throw e; await wait(Math.min(5000, 750 * 2 ** (i - 1))) }
  }
}

export async function withWorker({ account, token, bindings, script, cleanup, settleMs = 0, sqliteProbe = false, mobility = false }, run) {
  assert(await digest(account) === '8646c1593d4c9231e9c550befb9fd152b955ea1ca153c63fb08a8e7ddb62ceff')
  assert(bindings.every(b => !['AUTH_HASH','EXPIRES'].includes(b.name)))
  const name = 'pq-transport-' + randomBytes(10).toString('hex')
  const path = '/scripts/' + name
  const bearer = 'Bearer ' + randomBytes(32).toString('hex')
  const base = 'https://api.cloudflare.com/client/v4/accounts/' + account + '/workers'
  async function api(route, method = 'GET', body) {
    const headers = { authorization: 'Bearer ' + token }
    if (body && !(body instanceof FormData)) {
      body = JSON.stringify(body)
      headers['content-type'] = 'application/json'
    }
    const r = await fetch(base + route, { method, headers, body, redirect: 'error', signal: AbortSignal.timeout(30000) })
    const data = await r.json().catch(() => ({}))
    const code = Number(data.errors?.[0]?.code)
    if (r.status === 404 && code === 10007 && route === path + '/settings') return null
    if (!r.ok || !data.success) throw Error('Worker ' + method + ' HTTP ' + r.status + ' code ' + code)
    return data
  }
  const absent = async () => await api(path + '/settings') === null
  async function probeNamespaces() {
    const found = []
    for (let page = 1; page <= 10; page++) {
      const { result, result_info: info } = await api('/durable_objects/namespaces?per_page=1000&page=' + page)
      found.push(...result.filter(x => x.script === name))
      if (page * info.per_page >= info.total_count) return found
    }
    throw Error('Namespace inventory incomplete')
  }
  if (sqliteProbe) assert.equal((await probeNamespaces()).length, 0)
  const { subdomain } = (await api('/subdomain')).result
  assert(/^[a-z0-9-]+$/.test(subdomain) && await absent(), 'Account subdomain or name conflict')
  const origin = 'https://' + name + '.' + subdomain + '.workers.dev'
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
      { name: 'AUTH_HASH', type: 'plain_text', text: await digest(bearer) },
      { name: 'EXPIRES', type: 'json', json: Date.now() + 600000 }],
  }))
  const entry = sqliteProbe ? gate + "\nexport { Probe } from './trial.mjs'" : gate
  for (const [key, text] of [['index.mjs', entry], ['trial.mjs', script]]) {
    upload.set(key, new Blob([text], { type: 'application/javascript+module' }), key)
  }
  console.error('Temporary Worker', name)
  try {
    await api(path, 'PUT', upload)
    await api(path + '/subdomain', 'POST', { enabled: true, previews_enabled: false })
    if (settleMs) await pause(settleMs)
    await retry(async () => assert((await post('/ready')).ready), 10)
    cleanup.unauthorizedStatus = await post('/ready', true)
    assert.equal(cleanup.unauthorizedStatus, 403)
    let namespace
    if (sqliteProbe) {
      const active = await probeNamespaces()
      assert(active.length === 1 && active[0].use_sqlite && /^[a-f0-9]{32}$/.test(active[0].id))
      namespace = active[0].id
    }
    return await run((route, command) => post(route, false, command), namespace)
  } finally {
    cleanup.requests = attempts
    await retry(async () => {
      if (!await absent()) await api(path, 'DELETE')
      assert(await absent())
    })
    cleanup.workerAbsent = true
    if (sqliteProbe) {
      await retry(async () => assert.equal((await probeNamespaces()).length, 0))
      cleanup.classesAbsent = true
    }
  }
}
