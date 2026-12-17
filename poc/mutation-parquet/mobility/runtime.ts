import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'esbuild'
import { Miniflare } from 'miniflare'
import { startWorkerd, workerdVersion } from '../workerd.ts'

const dir = import.meta.dirname
const binary = process.env.WORKERD ?? join(dir, '../node_modules/.bin/workerd')

export type Command = { action: string; epoch?: number; [key: string]: unknown }
type Fixture = {
  runtime: string
  local: (command: Command | 'restart') => Promise<Record<string, unknown>>
  key: string
  script: string
}

export async function laboratory<T>(run: (fixture: Fixture) => Promise<T>): Promise<T> {
  const [runtime] = workerdVersion(binary)
  const key = randomBytes(32).toString('hex')
  const { outputFiles } = await build({
    absWorkingDir: dir,
    entryPoints: ['worker.mjs'],
    bundle: true,
    format: 'esm',
    write: false,
    external: ['cloudflare:workers'],
  })
  const script = outputFiles[0].text
  const config = await readFile(join(dir, 'standalone.capnp'), 'utf8')
  const root = await mkdtemp(join(tmpdir(), 'do-switch-'))
  try {
    await mkdir(join(root, 'state'))
    await writeFile(join(root, 'site.mjs'), script)
    await writeFile(join(root, 'standalone.capnp'), config.replace('__KEY__', key), { mode: 0o600 })
    const start = () => startWorkerd(binary, root, 'standalone.capnp')
    let server = await start()
    const local: Fixture['local'] = async (command) => {
      if (command !== 'restart') return server.post('/apply', command)
      await server.close()
      server = await start()
      return { restarted: true }
    }
    try {
      return await run({ runtime, local, key, script })
    } finally {
      await server.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

export async function simulate<T>(
  { script, key }: Fixture,
  run: (remote: (cmd: Command) => Promise<unknown>) => Promise<T>
): Promise<T> {
  const mf = new Miniflare({
    host: '127.0.0.1',
    port: 0,
    cf: false,
    modules: true,
    compatibilityDate: '2026-07-01',
    script,
    bindings: { ROLE: 'managed', KEY: key },
    durableObjects: { PROBES: { className: 'Probe', useSQLite: true } },
  })
  try {
    await mf.ready
    return await run(async (cmd) => {
      const response = await mf.dispatchFetch('http://local.test/apply', {
        method: 'POST',
        body: JSON.stringify(cmd),
      })
      assert.equal(response.status, 200)
      return response.json()
    })
  } finally {
    await mf.dispose()
  }
}
