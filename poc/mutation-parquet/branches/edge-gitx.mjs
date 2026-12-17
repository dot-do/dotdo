import { buildWorker } from '../build.mjs'
import { Miniflare } from 'miniflare'
import { digest } from '../shared.mjs'

export async function openEdgeMirror({ persist } = {}) {
  const script = await buildWorker(import.meta.dirname, 'edge-worker.mjs')
  const mf = new Miniflare({
    host: '127.0.0.1', port: 0, cf: false, modules: true, compatibilityDate: '2026-07-01',
    script, durableObjects: { MIRRORS: { className: 'Mirror', useSQLite: true } },
    ...(persist && { durableObjectsPersist: persist }),
  })
  try {
    const repos = await mf.getDurableObjectNamespace('MIRRORS')
    async function call(body) {
      const repo = repos.get(repos.idFromName(await digest(body.ns)))
      const response = await repo.fetch('https://mirror.internal/', { method: 'POST', body: JSON.stringify(body) })
      if (!response.ok) throw Error(await response.text())
      return response.json()
    }
    return {
      sync: (record, expected, { fail = false } = {}) =>
        call({ op: 'sync', ns: record.ns, branch: record.branch, record, expected, fail }),
      read: (ns, branch) => call({ op: 'read', ns, branch }),
      dump: ns => call({ op: 'dump', ns }),
      close: () => mf.dispose(),
    }
  } catch (error) {
    await mf.dispose()
    throw error
  }
}
