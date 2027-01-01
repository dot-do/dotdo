// Offline architecture check only. Synthetic hosts stand in for two trusted mappings.
// Run with Node 22 and the path to a v4 packages/runtime with dependencies installed.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

if (!process.argv[2]) throw Error('Pass the path to dotdo v4 packages/runtime')
const { Miniflare } = createRequire(resolve(process.argv[2], 'package.json'))('miniflare')
const prefix = '/_console'
const directory = await mkdtemp(join(tmpdir(), 'console-synthetic-'))
const options = {
  modules: true, cf: false, host: '127.0.0.1', compatibilityDate: '2026-07-14',
  assets: {
    directory, binding: 'ASSETS',
    routerConfig: {
      has_user_worker: true,
      static_routing: { user_worker: [prefix, prefix + '/*'], asset_worker: [prefix + '/assets/*'] },
    },
    assetConfig: { html_handling: 'none', not_found_handling: 'none' },
  },
  // No authentication or data here. A real host must authorize a target before bootstrap.
  script: `
    export default {
      async fetch(req, env) {
        const {hostname, pathname} = new URL(req.url)
        const target = hostname === 'one.example' ? 'one' : hostname === 'two.example' ? 'two' : null
        if (!target) return new Response(null, {status:404})
        const release = target === 'one' ? env.ONE : 'A'
        if (!/^\\/_console(\\/|$)/.test(pathname)) return new Response('host router')
        const headers = {'cache-control':'private, no-store'}
        if (!['GET','HEAD'].includes(req.method)) return new Response(null, {status:405,headers})
        if (pathname.startsWith('/_console/api/')) {
          if (pathname !== '/_console/api/v1/' + target + '/bootstrap')
            return Response.json({code:'not_found'}, {status:404,headers})
          return Response.json({target, release}, {headers})
        }
        if (pathname !== '/_console' && pathname !== '/_console/' &&
            pathname !== '/_console/i/' + target + '/data')
          return new Response(null, {status:404,headers})
        const asset = await env.ASSETS.fetch(new Request('https://assets.example/_console/_shell/' +
          release + '.html', {method:req.method, redirect:'manual'}))
        if (asset.status !== 200) return new Response(null,{status:503, headers})
        return new Response(asset.body, {headers: {...headers,'content-type':'text/html'}})
      }
    }
  `,
}
let mf
try {
  for (const id of ['A','B']) {
    const assets = join(directory, prefix, 'assets', id)
    const shell = join(directory, prefix, '_shell')
    await mkdir(assets, {recursive:true})
    await mkdir(shell, {recursive:true})
    await writeFile(join(assets, 'lazy.js'), 'export default "' + id + '"')
    await writeFile(join(shell, id + '.html'), '<script type="module" src="/_console/assets/' + id + '/lazy.js"></script>')
  }
  // A conflicting static file proves that API requests still reach the Worker.
  const shadow = join(directory, prefix, 'api/v1/one')
  await mkdir(shadow, {recursive:true})
  await writeFile(join(shadow, 'bootstrap'), 'must not shadow API')
  await writeFile(join(directory, 'host.txt'), 'host file')
  const request = (path, host = 'one', method = 'GET') =>
    mf.dispatchFetch('https://' + host + '.example' + path, {method, headers:{accept:'text/html'}})
  const html = async (host, id, path) => {
    const res = await request(path, host)
    assert.equal(res.status, 200, path)
    assert.match(res.headers.get('cache-control'), /no-store/)
    const url = (await res.text()).match(/src="([^"]+)"/)?.[1]
    assert.equal(url, prefix + '/assets/' + id + '/lazy.js')
    return url
  }
  const tabs = []
  for (const id of ['A','B','A']) {
    const config = {...options, bindings:{ONE:id}}
    if (!mf) mf = new Miniflare(config)
    else await mf.setOptions(config)
    await mf.ready
    tabs.push([id, await html('one', id, prefix + '/i/one/data')])
    await html('one', id, prefix)
    await html('two', 'A', prefix + '/')
    for (const [previous, url] of tabs) {
      const chunk = await request(url)
      assert.equal(chunk.status, 200)
      assert.equal(await chunk.text(), 'export default "' + previous + '"')
    }
    const api = await request(prefix + '/api/v1/one/bootstrap')
    assert.match(api.headers.get('cache-control'), /no-store/)
    assert.deepEqual(await api.json(), {target:'one',release:id})
    const wrong = await request(prefix + '/api/v1/two/bootstrap')
    assert.equal(wrong.status,404)
    assert.deepEqual(await wrong.json(), {code:'not_found'})
    for (const path of ['/assets/A/missing.js','/_shell/A.html','/i/two/data','/unknown']) {
      const miss = await request(prefix + path)
      assert.equal(miss.status,404,path)
      assert.equal(await miss.text(),'')
    }
    assert.equal((await request(prefix + '/', 'one','POST')).status,405)
    const head = await request(prefix + '/', 'one','HEAD')
    assert.equal(head.status,200)
    assert.equal(await head.text(),'')
    assert.equal(await (await request('/host.txt')).text(),'host file')
    assert.equal(await (await request('/rpc')).text(),'host router')
    assert.equal(await (await request('/_console-other')).text(),'host router')
    console.log('Passed with one on %s, two on A and %d retained tab(s)',id,tabs.length)
  }
} finally {
  try { await mf?.dispose() } finally { await rm(directory,{recursive:true,force:true}) }
}
