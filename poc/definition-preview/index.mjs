// One read-only projection of a synthetic, already lowered definition.
// The caller supplies parsed JSON. No module, route, template or script comes from it.
const surfaces = ['/', '/app', '/docs', '/listings/{id}', '/mcp', '/sdk.mjs', '/cli.mjs']

function record(value, fields) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype ||
      !Reflect.ownKeys(value).every(key => fields.includes(key) && 'value' in Object.getOwnPropertyDescriptor(value, key))) {
    throw new TypeError('Expected a JSON object with only ' + fields.join(', '))
  }
}

function snapshot(definition) {
  record(definition, ['kind', 'name', 'noun', 'rows'])
  const { kind, name, noun, rows } = definition
  if (!['digital-objects', 'business-as-code'].includes(kind) || noun !== 'Listing' ||
      typeof name !== 'string' || !name.trim() || name.length > 80 || !Array.isArray(rows) || rows.length > 1) {
    throw new TypeError('Expected a named Listing preview with zero or one synthetic row')
  }
  if (!rows.length) return { kind, name, row: null }
  const row = rows[0]
  record(row, ['id', 'title', 'applyUrl', 'listPrice', 'city', 'currency'])
  const home = Object.hasOwn(row, 'listPrice')
  const validText = value => typeof value === 'string' && value.trim() && value.length <= 180
  if (!validText(row.id) || !/^demo-[\w-]+:[\w.-]+$/.test(row.id) ||
      (home ? !Number.isSafeInteger(row.listPrice) || row.listPrice < 0 || 'title' in row || 'applyUrl' in row
            : !validText(row.title) || 'city' in row || 'currency' in row) ||
      ['city', 'currency', 'applyUrl'].some(k => k in row && !validText(row[k]))) {
    throw new TypeError('Expected a demo listing ID and either a whole price or a title')
  }
  return { kind, name, row: { ...row } }
}

const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
const json = (value, status = 200) => Response.json(value, { status, headers })
const esc = text => text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')

async function tool(request, lookup) {
  let call
  try { call = await request.json() }
  catch { return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400) }
  const id = call?.id
  const reply = data => json({ jsonrpc: '2.0', id, ...data })
  if (call?.jsonrpc !== '2.0' || !(typeof id === 'string' || Number.isSafeInteger(id))) {
    return json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } }, 400)
  }
  if (call.method !== 'tools/call') return reply({ error: { code: -32601, message: 'Expected tools/call' } })
  const args = call.params?.arguments
  if (call.params?.name !== 'listings_get' || typeof args?.id !== 'string' || Object.keys(args).length !== 1) {
    return reply({ error: { code: -32602, message: 'Expected listings_get with one ID' } })
  }
  const row = lookup(args.id)
  const content = [{ type: 'text', text: row ? JSON.stringify(row) : 'HTTP 404' }]
  return reply({ result: row ? { content, structuredContent: row } : { content, isError: true } })
}

// These two client modules are constant. Download either one independently.
const sdk = `export async function getListing(origin, id, fetcher = fetch) {
  const url = new URL('/listings/' + encodeURIComponent(id), origin)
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

function page(url, { kind, name, row }, lookup) {
  const id = url.searchParams.get('id') ?? row?.id ?? ''
  const found = lookup(id)
  const path = '/listings/' + encodeURIComponent(id)
  const detail = url.pathname === '/docs'
    ? `<h2>Read a listing</h2><p><code>GET /listings/{id}</code> returns a listing or HTTP 404.</p>
       <p>Call <code>listings_get</code> at <code>POST /mcp</code> with the same ID.</p>
       <p><a href="/sdk.mjs">SDK</a> · <code>getListing(origin, id)</code></p>
       <p><a href="/cli.mjs">CLI</a> · <code>node cli.mjs &lt;origin&gt; &lt;id&gt;</code></p>`
    : url.pathname === '/app'
      ? `<form action="/app"><label>Listing ID <input required name="id" value="${esc(id)}"></label>
         <button>Look up</button></form>${id && !found ? '<p>Listing unavailable</p>' : ''}`
      : '<p>Look up a listing by its source and ID.</p>'
  const example = found
    ? `<p><a href="${esc(path)}">GET ${esc(path)}</a></p><pre>${esc(JSON.stringify(found, null, 2))}</pre>`
    : !row ? '<p>No listing is available in this snapshot.</p>' : ''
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
  const lookup = id => data.row?.id === id ? data.row : null
  return {
    surfaces: [...surfaces],
    async fetch(request) {
      const url = new URL(request.url)
      const path = url.pathname
      const allow = path === '/mcp' ? 'POST' : 'GET'
      if (request.method !== allow) return new Response(null, { status: 405, headers: { ...headers, Allow: allow } })
      if (path === '/mcp') return tool(request, lookup)
      if (path === '/' || path === '/docs' || path === '/app') return page(url, data, lookup)
      if (path === '/sdk.mjs' || path === '/cli.mjs') return new Response(path === '/sdk.mjs' ? sdk : cli,
        { headers: { ...headers, 'Content-Type': 'text/javascript; charset=utf-8' } })
      if (path.startsWith('/listings/')) {
        let id
        try { id = decodeURIComponent(path.slice('/listings/'.length)) }
        catch { return json({ error: 'Invalid listing ID' }, 400) }
        const row = lookup(id)
        if (row) return json(row)
      }
      return json({ error: 'Not found' }, 404)
    },
  }
}
