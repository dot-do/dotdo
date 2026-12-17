// Standalone workerd for the synthetic export and owner transfer fixtures.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { existsSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'

// Exclude the controller's credentials, including its Wrangler configuration.
const env = (home: string) => ({ PATH: '/usr/bin:/bin', HOME: home })
const installed = resolve(import.meta.dirname, 'node_modules/.bin/workerd')
export const workerdPath = resolve(process.env.WORKERD || installed)

// An install without lifecycle scripts leaves a Node shim that drops control fd 3.
// Resolve the pinned native binary from that package's own dependencies.
function executable(): string {
  assert(existsSync(workerdPath), 'Install dependencies via npm ci in poc/mutation-parquet or set WORKERD')
  if (workerdPath !== installed) return workerdPath
  const arch = process.arch === 'x64' ? '64' : process.arch
  const os = process.platform === 'win32' ? 'windows' : process.platform
  const ext = process.platform === 'win32' ? '.exe' : ''
  return createRequire(realpathSync(installed)).resolve(`@cloudflare/workerd-${os}-${arch}/bin/workerd${ext}`)
}

export function workerdVersion(): string[] {
  const version = execFileSync(executable(), ['--version'], {
    encoding: 'utf8',
    env: env('/var/empty'),
    timeout: 10_000,
  })
    .trim()
    .split(/\r?\n/)
  assert(version[0].startsWith('workerd '), 'Unexpected workerd version')
  return version
}

export async function startWorkerd(dir: string, config = 'restore.capnp') {
  // Let workerd bind a free port and report it via its private control channel.
  const child = spawn(
    executable(),
    ['serve', config, '--control-fd=3', '--socket-addr=http=127.0.0.1:0'],
    {
      cwd: dir,
      env: env(dir),
      stdio: ['ignore', 'ignore', 'inherit', 'pipe'],
    }
  )
  const exited = new Promise<void>((done) => child.once('close', () => done()))
  const close = async () => {
    child.kill('SIGINT')
    const force = setTimeout(() => child.kill('SIGKILL'), 5_000)
    try {
      await exited
    } finally {
      clearTimeout(force)
    }
  }
  let timer: NodeJS.Timeout | undefined
  const ready = new Promise<number>((accept, reject) => {
    child.once('error', reject)
    child.once('close', () => reject(Error('workerd exited before listening')))
    const control = child.stdio[3]
    assert(control instanceof Readable)
    const lines = createInterface({ input: control })
    lines.on('line', (line) => {
      try {
        const msg = JSON.parse(line)
        if (msg.event !== 'listen' || msg.socket !== 'http') return
        assert(Number.isInteger(msg.port) && msg.port > 0 && msg.port <= 65535)
        accept(msg.port)
      } catch (error) {
        reject(error)
      }
    })
    lines.on('error', reject)
    timer = setTimeout(() => reject(Error('workerd startup timed out')), 15_000)
  })
  let port: number
  try {
    port = await ready
  } catch (error) {
    await close()
    throw error
  } finally {
    clearTimeout(timer)
  }
  const post = async <T = Record<string, unknown>>(path: string, value: unknown = null): Promise<T> => {
    assert(/^\/[a-z-]+$/.test(path), 'Unexpected workerd route')
    assert(child.exitCode === null && child.signalCode === null, 'workerd has exited')
    const response = await fetch('http://127.0.0.1:' + port + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', connection: 'close' },
      body: JSON.stringify(value),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })
    assert.equal(response.status, 200, path + ' returned ' + response.status)
    return (await response.json()) as T
  }
  return { post, close }
}
