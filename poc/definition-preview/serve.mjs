// Development server for a local, synthetic definition. No deployment or verifier credentials.
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { hash } from 'node:crypto'
import { loadPreviewRuntime } from './runtime.mjs'

const [uri, namespace, port = '4318'] = process.argv.slice(2)
if (!uri || !namespace) throw Error('Provide a document path, namespace and optional port')
const artifact = process.env.PREVIEW_RUNTIME_BUNDLE
const { compile, runtimeDigest } = await loadPreviewRuntime({
  ...(artifact ? { bundle: readFileSync(artifact) } : { mdxWorkspace: process.env.MDX_WORKSPACE }),
  expectedRuntimeDigest: process.env.PREVIEW_RUNTIME_SHA256,
})
const bytes = readFileSync(uri)
const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
const preview = compile(source, { uri, namespace })
const sourceDigest = hash('sha256', bytes)
const server = createServer(async (req, res) => {
  try {
    if (req.headers.host !== address() || !req.url.startsWith('/') || !['GET','POST'].includes(req.method)) {
      return res.writeHead(400).end()
    }
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > 16384) return res.writeHead(413).end()
      chunks.push(chunk)
    }
    const request = new Request('http://' + address() + req.url, {
      method: req.method, body: req.method === 'POST' ? Buffer.concat(chunks) : undefined,
      headers: { 'content-type': 'application/json' },
    })
    const response = await preview.fetch(request)
    res.writeHead(response.status, Object.fromEntries(response.headers))
    res.end(Buffer.from(await response.arrayBuffer()))
  } catch { res.writeHead(400).end() }
})
const address = () => '127.0.0.1:' + server.address().port
server.listen(Number(port), '127.0.0.1', () => {
  const origin = 'http://' + address()
  if (process.send) process.send({ origin, sourceDigest, runtimeDigest })
  else console.log('dotdo Test preview', origin, { sourceDigest, runtimeDigest })
})
if (process.send) process.once('disconnect', () => server.close())
