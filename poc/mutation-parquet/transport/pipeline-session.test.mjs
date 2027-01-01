import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { registerHooks } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

test('live authentication keeps the shared lock and captures both Wrangler replies privately', async t => {
  const launcher = join(homedir(), '.local', 'bin', 'wrangler-lock')
  const helper = pathToFileURL(launcher + '.mjs').href
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === helper) {
        const source = "export const lockedStdio = () => ['inherit', 'inherit', 'inherit', 'sentinel']"
        return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) }
      }
      return next(specifier, context)
    },
  })
  t.after(() => hooks.deregister())
  const { session } = await import('./pipeline-session.mjs')
  const calls = []
  t.mock.method(childProcess, 'execFileSync', (file, args, { stdio, env, cwd }) => {
    calls.push({ file, args, stdio, cwd, home: env.HOME })
    if (args[0] === 'whoami') return '│ Semantics.dev │ ' + 'a'.repeat(32) + ' │'
    throw Error('sensitive command output')
  })
  // Let the synthetic identity through the account pin without a real login.
  t.mock.method(crypto.subtle, 'digest', async () =>
    Buffer.from('8646c1593d4c9231e9c550befb9fd152b955ea1ca153c63fb08a8e7ddb62ceff', 'hex'))
  await assert.rejects(session(), { message: 'Wrangler unavailable' })
  assert.deepEqual(calls, [['whoami'], ['auth', 'token', '--json']].map(args => ({
    file: launcher, args, stdio: ['ignore', 'pipe', 'pipe', 'sentinel'],
    cwd: import.meta.dirname, home: process.env.HOME,
  })))
  childProcess.execFileSync.mock.mockImplementation(() => {
    throw Object.assign(Error('private details'), { stderr: 'wrangler-lock: OAuth storage inaccessible or read-only' })
  })
  await assert.rejects(session(), { message: 'Wrangler OAuth storage inaccessible or read-only' })
  assert.equal(childProcess.execFileSync.mock.callCount(), 3)
})
