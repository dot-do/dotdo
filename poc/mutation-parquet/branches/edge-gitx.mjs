import { build } from 'esbuild'
import { Miniflare } from 'miniflare'
import { fileURLToPath } from 'node:url'
import { digest } from '../shared.mjs'

export async function openEdgeMirror({ persist } = {}) {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('./edge-worker.mjs', import.meta.url))],
    bundle: true, format: 'esm', write: false, target: 'es2022',
  })
  const mf = new Miniflare({
    host: '127.0.0.1', port: 0, cf: false, modules: true, compatibilityDate: '2026-07-01',
    script: outputFiles[0].text, durableObjects: { MIRRORS: { className: 'Mirror', useSQLite: true } },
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
