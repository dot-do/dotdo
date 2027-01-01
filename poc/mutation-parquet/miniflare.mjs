import { Miniflare } from 'miniflare'

// All single-Worker experiments use an ephemeral loopback port and no cf lookup.
export function localWorker(options) {
  return new Miniflare({
    modules: true, compatibilityDate: '2026-07-01', ...options,
    host: '127.0.0.1', port: 0, cf: false,
  })
}

export async function postJson(mf, path, value) {
  const response = await mf.dispatchFetch('http://local.test/' + path, { method: 'POST', body: JSON.stringify(value) })
  if (!response.ok) throw Error(await response.text())
  return response.json()
}
