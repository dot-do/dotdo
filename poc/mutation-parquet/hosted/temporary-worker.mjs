// The hosted and transport trials own only their own short-lived script.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'
import { digest } from '../shared.mjs'

export async function retry(fn, attempts = 6, wait = pause) {
  for (let i = 1; ; i++) {
    try { return await fn() }
    catch (e) { if (i >= attempts) throw e; await wait(Math.min(5000, 750 * 2 ** (i - 1))) }
  }
}

export function temporaryWorker(options, send, wait) {
  return workerClient(options, send, wait)
}

// Long-running trials can finish in a later process. The saved capability
// and the originally observed SQLite namespace must both still match.
export async function removeSavedWorker({ account, token }, { name, bearer, namespace }, send, wait) {
  assert(/^[a-z0-9-]+$/.test(name) && /^Bearer [a-f0-9]{64}$/.test(bearer) &&
    /^[a-f0-9]{32}$/.test(namespace), 'Invalid saved Worker identity')
  const { remove } = await workerClient({ account, token, name }, send, wait, { bearer, namespace })
  const cleanup = {}
  await remove(cleanup)
  return cleanup
}

async function workerClient({ account, token, name }, send = fetch, wait = pause, saved) {
  const base = 'https://api.cloudflare.com/client/v4/accounts/' + account + '/workers'
  const path = '/scripts/' + name
  const bearer = saved?.bearer ?? 'Bearer ' + randomBytes(32).toString('hex')
  const marker = { name: 'AUTH_HASH', type: 'plain_text', text: await digest(bearer) }
  let attempted = false

  async function api(route, method = 'GET', body) {
    const headers = { authorization: 'Bearer ' + token }
    if (body && !(body instanceof FormData)) {
      body = JSON.stringify(body)
      headers['content-type'] = 'application/json'
    }
    const res = await send(base + route, { method, headers, body, redirect: 'error', signal: AbortSignal.timeout(30000) })
    const data = await res.json().catch(() => null)
    const code = Number(data?.errors?.[0]?.code)
    if (res.status === 404 && code === 10007 && route === path + '/settings') return null
    if (!res.ok || data?.success !== true) {
      if (method === 'PUT' && (data?.success === false || (res.status >= 400 && res.status < 500))) attempted = false
      throw Error('Worker ' + method + ' HTTP ' + res.status + ' code ' + code)
    }
    return data
  }

  const settings = () => api(path + '/settings')

  async function namespaces() {
    const found = []
    for (let page = 1; page <= 10; page++) {
      const { result, result_info: info } = await api('/durable_objects/namespaces?per_page=1000&page=' + page)
      found.push(...result.filter(x => x.script === name))
      if (page * info.per_page >= info.total_count) return found
    }
    throw Error('Namespace inventory incomplete')
  }

  async function deploy({ script, bindings, expires, modules = {} }) {
    assert(typeof script === 'string' && Number.isSafeInteger(expires) && expires > Date.now(), 'Invalid trial upload')
    assert(bindings.every(b => !['AUTH_HASH', 'EXPIRES'].includes(b.name)), 'Reserved trial binding')
    const classes = bindings.filter(b => b.type === 'durable_object_namespace').map(b => b.class_name)
    const upload = new FormData()
    upload.set('metadata', JSON.stringify({
      main_module: 'index.mjs', compatibility_date: '2026-07-01', limits: { cpu_ms: 10000 },
      observability: { enabled: false },
      ...(classes.length && { migrations: { new_tag: 'v1', steps: [{ new_sqlite_classes: classes }] } }),
      bindings: [...bindings, marker, { name: 'EXPIRES', type: 'json', json: expires }],
    }))
    for (const [file, text] of Object.entries({ ...modules, 'index.mjs': script })) {
      upload.set(file, new Blob([text], { type: 'application/javascript+module' }), file)
    }
    attempted = true
    await api(path, 'PUT', upload)
    await api(path + '/subdomain', 'POST', { enabled: true, previews_enabled: false })
  }

  // A missing PUT response is ambiguous. Recheck the per-trial marker on
  // every attempt, including when retrying after a missing DELETE response.
  async function owned() {
    const current = await settings()
    if (current === null) return false
    const bindings = current.result?.bindings?.filter(b => b.name === marker.name)
    assert(bindings?.length === 1 && bindings[0].type === marker.type && bindings[0].text === marker.text,
      'Unrecognized temporary Worker')
    return true
  }

  async function remove(cleanup) {
    if (!attempted && !saved) return
    await retry(async () => {
      if (await owned()) {
        if (saved) {
          const active = await namespaces()
          assert(active.length === 1 && active[0].use_sqlite && active[0].id === saved.namespace,
            'Unrecognized SQLite namespace')
        }
        await api(path, 'DELETE')
      }
      assert(await settings() === null, 'Worker cleanup incomplete')
      if (saved) assert(!(await namespaces()).length, 'Namespace cleanup incomplete')
    }, 6, wait)
    cleanup.workerAbsent = true
    if (saved) cleanup.classesAbsent = true
  }

  if (saved) return { remove }
  const { subdomain } = (await api('/subdomain')).result
  assert(/^[a-z0-9-]+$/.test(subdomain) && await settings() === null, 'Account subdomain or name conflict')
  const origin = 'https://' + name + '.' + subdomain + '.workers.dev'
  return { bearer, origin, namespaces, deploy, owned, remove }
}
