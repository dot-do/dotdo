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

export async function temporaryWorker({ account, token, name }, send = fetch, wait = pause) {
  const base = 'https://api.cloudflare.com/client/v4/accounts/' + account + '/workers'
  const path = '/scripts/' + name
  const bearer = 'Bearer ' + randomBytes(32).toString('hex')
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
  const { subdomain } = (await api('/subdomain')).result
  assert(/^[a-z0-9-]+$/.test(subdomain) && await settings() === null, 'Account subdomain or name conflict')
  const origin = 'https://' + name + '.' + subdomain + '.workers.dev'

  async function namespaces() {
    const found = []
    for (let page = 1; page <= 10; page++) {
      const { result, result_info: info } = await api('/durable_objects/namespaces?per_page=1000&page=' + page)
      found.push(...result.filter(x => x.script === name))
      if (page * info.per_page >= info.total_count) return found
    }
    throw Error('Namespace inventory incomplete')
  }

  async function deploy(upload) {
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
    if (!attempted) return
    await retry(async () => {
      if (await owned()) await api(path, 'DELETE')
      assert(await settings() === null, 'Worker cleanup incomplete')
    }, 6, wait)
    cleanup.workerAbsent = true
  }

  return { bearer, marker, origin, namespaces, deploy, owned, remove }
}
