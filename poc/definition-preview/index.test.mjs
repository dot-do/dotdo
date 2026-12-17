import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { prepareDocument } from './document.mjs'
import { createPreview } from './index.mjs'

const origin = 'https://preview.test'
const home = { id: 'demo-mls:701', listPrice: 319000 }
const job = { id: 'demo-board:702', title: 'Senior Data Engineer' }
const definition = (kind, name, row) => ({ kind, name, noun: 'Listing', rows: row ? [row] : [] })
const get = (preview, path) => preview.fetch(new Request(origin + path))
const post = (preview, body) => preview.fetch(new Request(origin + '/mcp', { method: 'POST', body }))
const rpc = (preview, id) => post(preview, JSON.stringify({
  jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'listings_get', arguments: { id } },
}))

for (const kind of ['digital-objects', 'business-as-code']) {
  for (const [name, first, update, other] of [
    ['Homes', { ...home, listPrice: 325000 }, home, job],
    ['Jobs', { ...job, title: 'Data Engineer' }, job, home],
  ]) {
    test(kind + ' ' + name + ' preserves the lookup across two editions and an empty snapshot', async () => {
      const path = '/listings/' + encodeURIComponent(first.id)
      for (const row of [first, update, null]) {
        const preview = createPreview(definition(kind, name, row))
        const http = await get(preview, path)
        assert.equal(http.status, row ? 200 : 404)
        if (row) assert.deepEqual(await http.json(), row)
        const cross = await get(preview, '/listings/' + encodeURIComponent(other.id))
        assert.equal(cross.status, 404)
        const result = await rpc(preview, first.id)
        assert.equal(result.status, 200)
        const message = await result.json()
        assert.equal(message.id, 8)
        assert.equal(message.jsonrpc, '2.0')
        if (row) {
          assert.deepEqual(message.result.structuredContent, row)
          assert.deepEqual(JSON.parse(message.result.content[0].text), row)
          assert.equal(message.result.isError, undefined)
        } else assert.equal(message.result.isError, true)
      }
    })
  }
}

test('documents require a host namespace and cannot select their own preview kind', () => {
  const data = { name: 'Homes', noun: 'Listing', rows: [home] }
  const compile = (namespace, patch) => prepareDocument('source', {
    namespace, uri: 'homes.mdx',
    parse: () => ({ type: 'Business', data, ...patch }),
    compileGherkin: () => ({ cases: [{}] }),
  })
  assert.equal(compile('homes.test').caseCount, 1)
  for (const missing of [undefined, '', '  ']) assert.throws(() => compile(missing), /namespace/)
  assert.throws(() => compile('homes.test', { id: 'https://jobs.test' }), /namespace/)
  assert.throws(() => compile('homes.test', { data: { ...data, kind: 'digital-objects' } }), /document/)
})

test('the preview snapshots only the supported JSON fields', async () => {
  const input = definition('digital-objects', 'Homes', { ...home })
  const preview = createPreview(input)
  input.rows[0].listPrice = 7
  assert.deepEqual(await (await get(preview, '/listings/demo-mls%3A701')).json(), home)
  for (const patch of [
    { kind: 'other' }, { noun: 'Person' }, { template: 'custom' }, { rows: [home, job] },
    { rows: [{ ...home, secret: 1 }] }, { rows: [{ ...job, listPrice: 1 }] },
    { rows: [{ ...home, listPrice: 1.5 }] }, { rows: [{ ...home, id: 'bad/id' }] },
    { rows: [{ ...home, applyUrl: 'extra' }] }, { rows: [{ ...job, city: 'extra' }] },
    { rows: [{ ...job, applyUrl: ' ' }] }, { rows: [{ ...home, currency: 1 }] },
    { rows: [Object.defineProperty({ ...job }, 'title', { enumerable: false })] },
    { rows: [{ ...home, get city() { throw Error('unexpected getter') } }] },
  ]) assert.throws(() => createPreview({ ...input, ...patch }), TypeError)
})

test('write attempts and unsupported calls are rejected', async () => {
  const preview = createPreview(definition('business-as-code', 'Homes', home))
  for (const method of ['PUT', 'PATCH', 'DELETE', 'POST']) {
    const result = await preview.fetch(new Request(origin + '/listings/demo-mls%3A701', { method }))
    assert.equal(result.status, 405)
    assert.equal(result.headers.get('allow'), 'GET')
  }
  assert.equal((await get(preview, '/listings/%ZZ')).status, 400)
  assert.equal((await get(preview, '/mcp')).status, 405)
  assert.equal((await (await rpc(preview, job.id)).json()).result.isError, true)
})

test('MCP errors preserve valid request IDs and distinguish invalid envelopes', async () => {
  const preview = createPreview(definition('business-as-code', 'Homes', home))
  const call = { jsonrpc: '2.0', id: 0, method: 'tools/call' }
  for (const [body, status, id, code] of [
    ['{', 400, null, -32700],
    ['null', 400, null, -32600],
    [JSON.stringify({ ...call, method: 'tools/list' }), 200, 0, -32601],
    [JSON.stringify({ ...call, id: 'a', params: { name: 'listings_delete', arguments: { id: home.id } } }), 200, 'a', -32602],
  ]) {
    const response = await post(preview, body)
    assert.equal(response.status, status)
    const message = await response.json()
    assert.equal(message.id, id)
    assert.equal(message.error.code, code)
  }
})

test('site, app and docs use the same listing and escape supplied text', async () => {
  const preview = createPreview(definition('business-as-code', 'Jobs <test>', { ...job, title: '<b>Engineer</b>' }))
  for (const path of ['/', '/app', '/docs']) {
    const page = await (await get(preview, path)).text()
    assert.match(page, /href="\/listings\/demo-board%3A702"/)
    assert.match(page, /href="\/docs"/)
    assert.match(page, /href="\/app"/)
    assert.match(page, /&lt;b&gt;Engineer&lt;\/b&gt;/)
    assert.doesNotMatch(page, /<test>|<b>/)
  }
  const other = await (await get(preview, '/app?id=demo-mls%3A701')).text()
  assert.match(other, /Listing unavailable/)
  assert.doesNotMatch(other, /Engineer/)
  const docs = await (await get(preview, '/docs')).text()
  for (const path of ['/sdk.mjs', '/cli.mjs']) assert.ok(docs.includes('href="' + path + '"'))
})

test('trusted SDK and CLI modules run against the same in-process fetch handler', async () => {
  const preview = createPreview(definition('digital-objects', 'Homes', home))
  const other = createPreview(definition('business-as-code', 'Jobs', job))
  const module = async path => {
    const source = await (await get(preview, path)).text()
    assert.equal(source, await (await get(other, path)).text())
    return 'data:text/javascript;base64,' + Buffer.from(source).toString('base64')
  }
  const { getListing } = await import(await module('/sdk.mjs'))
  assert.deepEqual(await getListing(origin, home.id, preview.fetch), home)
  assert.equal(await getListing(origin, job.id, preview.fetch), null)
  for (const id of ['.', '..']) assert.equal(await getListing(origin, id, preview.fetch), null)
  const cli = await module('/cli.mjs')
  // Exercise the actual CLI exit codes without binding a socket or writing a file.
  const program = `import { createPreview } from '${import.meta.resolve('./index.mjs')}'
    globalThis.fetch = createPreview(${JSON.stringify(definition('digital-objects', 'Homes', home))}).fetch
    await import('${cli}')`
  for (const id of [home.id, job.id]) {
    const run = spawnSync(process.execPath, ['--input-type=module', '-', origin, id], { input: program, encoding: 'utf8' })
    assert.equal(run.status, id === home.id ? 0 : 1, run.stderr)
    assert.deepEqual(JSON.parse(run.stdout), id === home.id ? home : null)
  }
})
