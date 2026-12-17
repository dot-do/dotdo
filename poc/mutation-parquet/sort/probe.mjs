import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { Miniflare } from 'miniflare'

const entryPoints = [fileURLToPath(new URL('./keys.mjs', import.meta.url))]
const options = { entryPoints, bundle: true, minify: true, write: false, format: 'esm', target: 'es2022' }
const script = (await build(options)).outputFiles[0].text
const mf = new Miniflare({ script, modules: true, host: '127.0.0.1', port: 0, cf: false, compatibilityDate: '2026-07-01' })
const call = body => mf.dispatchFetch('http://sort.local/keys', { method: 'POST', body })
const keys = Array.from({ length: 5000 }, (_, i) => {
  const owner = 's' + String(Math.floor(i / 50)).padStart(3, '0')
  const n = i * 17 % 50
  const id = owner + ':p' + String(n % 40).padStart(6, '0')
  return [id, n < 45 ? 1 : 2, n % 45 + 1]
})
const result = { runtime: 'Miniflare Worker simulation only', minifiedBytes: Buffer.byteLength(script),
  keys: keys.length, pages: 0, maxPageBytes: 0, requestsBytes: 0, responsesBytes: 0 }
try {
  for (let start = 0; start < keys.length; start += 128) {
    const page = keys.slice(start, start + 128)
    const body = JSON.stringify(page)
    const res = await call(body)
    assert.equal(res.status, 200)
    const response = await res.text(), order = JSON.parse(response)
    assert.deepEqual(order.toSorted((a, b) => a - b), [...page.keys()])
    for (let i = 1; i < page.length; i++) {
      const [id, g, seq] = page[order[i - 1]], [next, h, t] = page[order[i]]
      assert.ok(id < next || (id === next && (g > h || (g === h && seq > t))))
    }
    result.pages++
    result.maxPageBytes = Math.max(result.maxPageBytes, body.length)
    result.requestsBytes += body.length
    result.responsesBytes += response.length
  }
  assert.equal((await call(JSON.stringify(keys.slice(0, 129)))).status, 400)
  assert.equal((await call(' '.repeat(16385))).status, 413)
  console.log(JSON.stringify(result, null, 2))
} finally { await mf.dispose() }
