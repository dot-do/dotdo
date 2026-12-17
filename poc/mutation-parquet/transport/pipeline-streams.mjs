// Stream and pipeline names are unique to a trial. Never retry creation or load.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { event } from './k2-fixture.mjs'
import { retry } from '../hosted/temporary-worker.mjs'

const validId = id => typeof id === 'string' && /^[a-f0-9]{32}$/.test(id)
export const eventFields = Object.entries(event(0, 0)).map(([name, value]) =>
  ({ name, type: typeof value === 'number' ? 'int64' : 'string', required: true }))

export async function temporaryResources({ account, token, stopped }, kind, count = 1, pause = wait) {
  assert(kind === 'streams' || kind === 'pipelines')
  const root = 'https://api.cloudflare.com/client/v4/accounts/' + account + '/pipelines/v1/' + kind
  const issued = new Map()
  async function api(path, method = 'GET', value) {
    const res = await fetch(root + path, { method, redirect: 'error', signal: AbortSignal.timeout(20000),
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: value && JSON.stringify(value) })
    const data = await res.json().catch(() => null)
    // Only a lost reply permits reconciliation by random name alone. A definite
    // response requires a verified ID before we can remove anything.
    if (method === 'POST' && (typeof data?.success === 'boolean' || (res.status >= 400 && res.status < 500))) {
      issued.delete(value.name)
    }
    if (!res.ok || data?.success !== true) {
      throw Error('Control ' + method + ' HTTP ' + res.status + ' code ' + Number(data?.errors?.[0]?.code))
    }
    return data
  }
  async function inventory() {
    const { result, result_info } = await api('?per_page=100')
    assert(Array.isArray(result) && result.length < 100 && (result_info?.total_count ?? result.length) === result.length &&
      result.every(s => validId(s?.id) && typeof s.name === 'string') &&
      new Set(result.map(s => s.id)).size === result.length && new Set(result.map(s => s.name)).size === result.length,
      'Incomplete or ambiguous inventory')
    return result
  }

  const before = await inventory()
  assert(before.length + count <= 20, 'Insufficient capacity')
  const original = id => before.some(s => s.id === id)
  const matches = s => issued.has(s.name) || [...issued.values()].includes(s.id)

  async function create(name, config) {
    assert(!stopped() && issued.size < count && !issued.has(name) && !before.some(s => s.name === name),
      'Stopped or name conflict')
    issued.set(name, null) // A lost reply can be reconciled by the new random name.
    const { result } = await api('', 'POST', { ...config, name })
    assert(result?.name === name && validId(result.id) && !original(result.id) &&
      ![...issued.values()].includes(result.id), 'Wrong identity')
    issued.set(name, result.id)
    return result
  }
  async function read({ id, name }) {
    assert(validId(id) && issued.get(name) === id, 'Unknown identity')
    const { result: item } = await api('/' + id)
    assert(item.id === id && item.name === name, 'Identity changed')
    return item
  }
  async function remove() {
    if (!issued.size) return 0
    await retry(async () => {
      for (const item of (await inventory()).filter(matches)) {
        const id = issued.get(item.name)
        assert(!original(item.id) && (id === null || id === item.id), 'Unrecognized cleanup target')
        issued.set(item.name, item.id)
        await api('/' + item.id, 'DELETE')
      }
      assert(!(await inventory()).some(matches), 'Cleanup incomplete')
    }, 6, pause)
    return issued.size
  }
  return { create, read, remove }
}

export async function withStreams(options, run, pause = wait) {
  const { count, http = false, stopped, cleanup } = options
  const { create, read, remove } = await temporaryResources(options, 'streams', count, pause)
  const streams = []
  try {
    for (let i = 0; i < count; i++) {
      const name = 'pq_cdc_' + randomBytes(10).toString('hex')
      console.error('Temporary stream', name)
      const created = await create(name, { http: { enabled: http, authentication: true }, schema: { fields: eventFields } })
      const stream = await read(created)
      assert(stream.http?.enabled === http, 'Unexpected stream mode')
      if (http) {
        const origin = 'https://' + stream.id + '.ingest.cloudflare.com'
        assert(stream.http.authentication === true && [origin, origin + '/', origin + '/v1'].includes(stream.endpoint),
          'Unexpected stream endpoint')
      }
      assert(eventFields.every(f => stream.schema?.fields.some(s => s.name === f.name && s.type === f.type)), 'Wrong fields')
      streams.push(stream)
    }
    await pause(5000)
    assert(!stopped(), 'Stopped')
    return await run(streams)
  } finally {
    const absent = await remove()
    if (count === 1) cleanup.streamAbsent = absent === 1
    else cleanup.streamsAbsent = absent
  }
}
