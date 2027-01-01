import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildWorker } from '../build.mjs'
import { localWorker, postJson } from '../miniflare.mjs'
import { startWorkerd, workerdVersion } from '../workerd.ts'

const dir = import.meta.dirname

export type Command = { action: string; epoch?: number; [key: string]: unknown }
type Fixture = {
  runtime: string
  local: (command: Command | 'restart') => Promise<Record<string, unknown>>
  key: string
  script: string
}

export async function laboratory<T>(run: (fixture: Fixture) => Promise<T>): Promise<T> {
  const [runtime] = workerdVersion()
  const key = randomBytes(32).toString('hex')
  const script = await buildWorker(dir)
  const config = await readFile(join(dir, 'standalone.capnp'), 'utf8')
  const root = await mkdtemp(join(tmpdir(), 'do-switch-'))
  try {
    await mkdir(join(root, 'state'))
    await writeFile(join(root, 'site.mjs'), script)
    await writeFile(join(root, 'standalone.capnp'), config.replace('__KEY__', key), { mode: 0o600 })
    const start = () => startWorkerd(root, 'standalone.capnp')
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
  const mf = localWorker({
    script,
    bindings: { ROLE: 'managed', KEY: key },
    durableObjects: { PROBES: { className: 'Probe', useSQLite: true } },
  })
  try {
    return await run(cmd => postJson(mf, 'apply', cmd))
  } finally {
    await mf.dispose()
  }
}
