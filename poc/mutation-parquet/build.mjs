// Build a single in-memory module, including for checkouts with TypeScript imports.
import { build } from 'esbuild'

export async function buildModule(options) {
  const { outputFiles } = await build({ ...options, bundle: true, format: 'esm', write: false })
  if (outputFiles.length !== 1) throw Error('Expected a single bundled module')
  return outputFiles[0]
}

export async function loadModule(options) {
  const { contents: bytes } = await buildModule({ platform: 'node', ...options })
  const module = await import('data:text/javascript;base64,' + Buffer.from(bytes).toString('base64'))
  return { module, bytes }
}

export async function buildWorker(directory, entry = 'worker.mjs', options = {}) {
  const { text } = await buildModule({
    absWorkingDir: directory,
    entryPoints: [entry],
    target: 'es2022',
    external: ['cloudflare:workers'],
    ...options,
  })
  return text
}
