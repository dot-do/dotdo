// One read-only projection of a synthetic, already lowered definition.
// The caller supplies parsed JSON. No module, route, template or script comes from it.
const listingPrefix = '/listings/'
const listingId = /^demo-[\w-]+:[\w.-]+$/
const validText = (value, max = 180) => typeof value === 'string' && value.length <= max && value.trim() !== ''

function record(value, fields) {
  const plain = value && Object.getPrototypeOf(value) === Object.prototype
  if (!plain || !Reflect.ownKeys(value).every(key => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    return fields.includes(key) && descriptor.enumerable && 'value' in descriptor
  })) {
    throw new TypeError('Expected a JSON object with only ' + fields.join(', '))
  }
}

function listing(row) {
  const home = row && Object.hasOwn(row, 'listPrice')
  const optional = home ? ['city', 'currency'] : ['applyUrl']
  record(row, ['id', home ? 'listPrice' : 'title', ...optional])
  if (!validText(row.id) || !listingId.test(row.id)) throw new TypeError('Expected a demo listing ID')
  if (home ? !Number.isSafeInteger(row.listPrice) || row.listPrice < 0 : !validText(row.title)) {
    throw new TypeError('Expected a whole price or a title')
  }
  for (const field of optional) {
    if (Object.hasOwn(row, field) && !validText(row[field])) throw new TypeError('Invalid ' + field)
  }
  return { ...row }
}

function snapshot(definition) {
  record(definition, ['kind', 'name', 'noun', 'rows'])
  const { kind, name, noun, rows } = definition
  if (!['digital-objects', 'business-as-code'].includes(kind) || noun !== 'Listing' ||
      !validText(name, 80) || !Array.isArray(rows) || rows.length > 1) {
    throw new TypeError('Expected a named Listing preview with zero or one synthetic row')
  }
  const row = rows.length ? listing(Object.getOwnPropertyDescriptor(rows, 0)?.value) : null
  return { kind, name, exampleId: row?.id ?? '', lookup: id => row?.id === id ? row : null }
}

const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
const json = (value, status = 200) => Response.json(value, { status, headers })
const esc = text => text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')

function rpcError(code, message, id = null) {
  return json({ jsonrpc: '2.0', id, error: { code, message } }, id === null ? 400 : 200)
}

async function tool(request, lookup) {
  let call
  try { call = await request.json() }
  catch { return rpcError(-32700, 'Parse error') }
  const { jsonrpc, id, method, params } = call ?? {}
  if (jsonrpc !== '2.0' || !(typeof id === 'string' || Number.isSafeInteger(id))) {
    return rpcError(-32600, 'Invalid request')
  }
  if (method !== 'tools/call') return rpcError(-32601, 'Expected tools/call', id)
  const args = params?.arguments
  if (params?.name !== 'listings_get' || typeof args?.id !== 'string' || Object.keys(args).length !== 1) {
    return rpcError(-32602, 'Expected listings_get with one ID', id)
  }
  const row = lookup(args.id)
  const content = [{ type: 'text', text: row ? JSON.stringify(row) : 'HTTP 404' }]
  return json({ jsonrpc, id, result: row ? { content, structuredContent: row } : { content, isError: true } })
}

// These two client modules are constant. Download either one independently.
const sdk = `export async function getListing(origin, id, fetcher = fetch) {
  if (typeof id !== 'string' || !${listingId}.test(id)) return null
  const url = new URL('${listingPrefix}' + encodeURIComponent(id), origin)
  const response = await fetcher(new Request(url))
  if (response.status === 404) return null
  if (!response.ok) throw Error('HTTP ' + response.status)
  return response.json()
}
`
const cli = sdk + `const [origin, id] = process.argv.slice(2)
if (!origin || !id) throw Error('Usage: node cli.mjs <origin> <id>')
const result = await getListing(origin, id)
console.log(JSON.stringify(result))
if (!result) process.exitCode = 1
`
const clients = { '/sdk.mjs': sdk, '/cli.mjs': cli }

const pages = {
  '/': () => '<p>Look up a listing by its source and ID.</p>',
  '/app': (id, found) =>
    `<form action="/app"><label>Listing ID <input required name="id" value="${esc(id)}"></label>
     <button>Look up</button></form>${id && !found ? '<p>Listing unavailable</p>' : ''}`,
  '/docs': () =>
    `<h2>Read a listing</h2><p><code>GET ${listingPrefix}{id}</code> returns a listing or HTTP 404.</p>
     <p>Call <code>listings_get</code> at <code>POST /mcp</code> with the same ID.</p>
     <p><a href="/sdk.mjs">SDK</a> · <code>getListing(origin, id)</code></p>
     <p><a href="/cli.mjs">CLI</a> · <code>node cli.mjs &lt;origin&gt; &lt;id&gt;</code></p>`,
}

function page(url, { kind, name, exampleId, lookup }) {
  const id = url.searchParams.get('id') ?? exampleId
  const found = lookup(id)
  const detail = pages[url.pathname](id, found)
  let example = exampleId ? '' : '<p>No listing is available in this snapshot.</p>'
  if (found) {
    const path = listingPrefix + encodeURIComponent(found.id)
    example = `<p><a href="${path}">GET ${path}</a></p><pre>${esc(JSON.stringify(found, null, 2))}</pre>`
  }
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(name)} · Test</title>
<style>body{max-width:44rem;margin:3rem auto;padding:0 1rem;font:16px/1.6 system-ui;color:#173537}
a{color:#116562}pre,input,button{padding:.6rem}pre{background:#eef5f3;white-space:pre-wrap;overflow-wrap:anywhere}
input{max-width:65%}button{background:#115c54;color:white;border:0}</style>
<nav><a href="/">Overview</a> · <a href="/app">Lookup</a> · <a href="/docs">Documentation</a></nav>
<main><h1>${esc(name)}</h1><p>Synthetic Test · ${kind} · Read only</p>${detail}${example}</main></html>`, {
    headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'" },
  })
}

export function createPreview(definition) {
  const data = snapshot(definition)
  return {
    surfaces: [...Object.keys(pages), listingPrefix + '{id}', '/mcp', ...Object.keys(clients)],
    async fetch(request) {
      const url = new URL(request.url)
      const path = url.pathname
      const allow = path === '/mcp' ? 'POST' : 'GET'
      if (request.method !== allow) return new Response(null, { status: 405, headers: { ...headers, Allow: allow } })
      if (path === '/mcp') return tool(request, data.lookup)
      if (Object.hasOwn(pages, path)) return page(url, data)
      if (Object.hasOwn(clients, path)) return new Response(clients[path], {
        headers: { ...headers, 'Content-Type': 'text/javascript; charset=utf-8' },
      })
      if (path.startsWith(listingPrefix)) {
        let id
        try { id = decodeURIComponent(path.slice(listingPrefix.length)) }
        catch { return json({ error: 'Invalid listing ID' }, 400) }
        const row = data.lookup(id)
        if (row) return json(row)
      }
      return json({ error: 'Not found' }, 404)
    },
  }
}
