import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { digest } from '../shared.mjs'

export async function assertBenchmarkAccount(account) {
  assert(await digest(account) === '8646c1593d4c9231e9c550befb9fd152b955ea1ca153c63fb08a8e7ddb62ceff', 'Account mismatch')
}

export async function session() {
  // Load only for live trials. A locked parent must pass its descriptor to
  // the launcher, while Wrangler's account and token output stay private.
  const launcher = join(homedir(), '.local', 'bin', 'wrangler-lock')
  const { lockedStdio } = await import(pathToFileURL(launcher + '.mjs'))
  const stdio = lockedStdio()
  stdio.splice(0, 3, 'ignore', 'pipe', 'pipe')
  const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', NO_COLOR: '1' }
  delete env.SEMANTICS_K2_TOKEN
  for (const prefix of ['CF_', 'CLOUDFLARE_']) {
    for (const key of ['API_TOKEN', 'API_KEY', 'ACCOUNT_ID']) delete env[prefix + key]
  }
  function wrangler(...args) {
    try {
      return childProcess.execFileSync(launcher, args, { cwd: import.meta.dirname, env, encoding: 'utf8',
        stdio, timeout: 30000 })
    } catch (error) {
      if (String(error.stderr).startsWith('wrangler-lock: OAuth storage inaccessible or read-only')) {
        throw Error('Wrangler OAuth storage inaccessible or read-only')
      }
      throw Error('Wrangler unavailable')
    }
  }
  const matches = [...wrangler('whoami').matchAll(/^│\s*Semantics\.dev\s*│\s*([a-f0-9]{32})\s*│\s*$/gm)]
  assert(matches.length === 1, 'Semantics.dev unavailable')
  const account = matches[0][1]
  await assertBenchmarkAccount(account)
  env.CLOUDFLARE_ACCOUNT_ID = account
  let token
  const output = wrangler('auth', 'token', '--json')
  try { token = JSON.parse(output).token } catch {}
  assert(token, 'Missing Wrangler OAuth')
  return { account, token }
}
