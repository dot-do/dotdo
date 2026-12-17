import { build } from 'esbuild'
import { Miniflare } from 'miniflare'
import assert from 'node:assert/strict'
import { campaign, trials, followup } from './trials.mjs'
const inline = process.argv.includes('--inline')
import { normalizePolicy } from '../policy.mjs'
import { digest } from '../shared.mjs'

const bundle = await build({ entryPoints: [new URL('tune.mjs', import.meta.url).pathname],
  bundle: true, format: 'esm', write: false, target: 'es2022', minify: true })
const mf = new Miniflare({
  host: '127.0.0.1', port: 0, cf: false, modules: true, compatibilityDate: '2026-07-01',
  script: bundle.outputFiles[0].text, bindings: {
    AUTH_HASH: await digest('local'), EXPIRES: Date.now() + 900000,
    BUCKETS: 1, POLICY: normalizePolicy({ defaults: { reverseEdges: 'global' } }), INLINE: inline,
  },
  durableObjects: {
    WRITERS: { className: 'Projector', useSQLite: true },
    SOURCES: { className: 'Source', useSQLite: true },
  },
  r2Buckets: ['FILES'],
})
async function invoke(route, anonymous = false) {
  const response = await mf.dispatchFetch('http://local.test' + route, {
    method: 'POST', headers: anonymous ? {} : { authorization: 'local' },
  })
  if (anonymous) return response.status
  if (!response.ok) throw Error(route + ' failed ' + await response.text())
  return response.json()
}
const results = []
try {
  assert.equal(await invoke('/ready', true), 403)
  assert((await invoke('/ready')).ready)
  const selected = inline ? followup : process.argv.includes('--full') ? trials : trials.filter(t => /[03]$/.test(t.id))
  await campaign(invoke, results, console.error, selected)
  assert.equal((await invoke('/clear')).deleted, selected.length * 14)
  console.log(JSON.stringify({ node: process.version, runs: results }, null, 2))
} finally {
  await mf.dispose()
}
