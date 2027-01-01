import assert from 'node:assert/strict'
import { retry } from './temporary-worker.mjs'

// Raw object downloads are verified separately. Control-plane replies must
// positively confirm success before a trial can claim a bucket or its contents.
export function accountApi({ account, token }, timeout = 30000) {
  const base = 'https://api.cloudflare.com/client/v4/accounts/' + account
  return async function api(path, method = 'GET', value, absentCode, raw = false) {
    const response = await fetch(base + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(timeout),
      headers: { authorization: 'Bearer ' + token, ...(value && { 'content-type': 'application/json' }) },
      body: value ? JSON.stringify(value) : undefined,
    })
    if (raw && response.ok) return Buffer.from(await response.arrayBuffer())
    if (method === 'DELETE' && response.status === 204) return
    const data = await response.json().catch(() => null)
    const code = Number(data?.errors?.[0]?.code)
    if (absentCode && response.status === 404 && code === absentCode) return null
    if (!response.ok || data?.success !== true || (method === 'GET' && data.result == null)) {
      throw Error(method + ' ' + path.split('/')[1] + ' HTTP ' + response.status + ' code ' + code)
    }
    const { result, result_info: info } = data
    if (Array.isArray(result)) {
      assert(!info?.cursor && (info?.total_count ?? result.length) === result.length, 'Incomplete inventory')
    }
    return result
  }
}

export async function temporaryBucket(api, name) {
  const path = '/r2/buckets/' + name
  async function absent() {
    const bucket = await api(path, 'GET', null, 10006)
    assert(bucket === null || bucket?.name === name, 'Unrecognized bucket')
    return bucket === null
  }
  assert(await absent(), 'Bucket name conflict')
  let created = false
  async function create() {
    const bucket = await api('/r2/buckets', 'POST', { name, storage_class: 'Standard' })
    assert(bucket?.name === name, 'Bucket creation unconfirmed')
    created = true
  }
  async function remove(cleanup, validateKeys) {
    if (!created) return
    await retry(async () => {
      if (await absent()) return
      const objects = await api(path + '/objects?limit=300')
      for (const key of validateKeys(objects)) await api(path + '/objects/' + key, 'DELETE')
      await api(path, 'DELETE')
      assert(await absent(), 'Bucket cleanup incomplete')
    })
    cleanup.bucketAbsent = true
  }
  return { path, create, remove }
}
