import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { digest } from '../shared.mjs'

export async function session() {
  const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', NO_COLOR: '1' }
  delete env.SEMANTICS_K2_TOKEN
  for (const prefix of ['CF_', 'CLOUDFLARE_']) {
    for (const key of ['API_TOKEN', 'API_KEY', 'ACCOUNT_ID']) delete env[prefix + key]
  }
  function wrangler(...args) {
    try {
      return execFileSync('wrangler', args, { cwd: import.meta.dirname, env, encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'], timeout: 30000 })
    } catch { throw Error('Wrangler unavailable') }
  }
  const matches = [...wrangler('whoami').matchAll(/^│\s*Semantics\.dev\s*│\s*([a-f0-9]{32})\s*│\s*$/gm)]
  assert(matches.length === 1, 'Semantics.dev unavailable')
  const account = matches[0][1]
  assert(await digest(account) === '8646c1593d4c9231e9c550befb9fd152b955ea1ca153c63fb08a8e7ddb62ceff', 'Account mismatch')
  env.CLOUDFLARE_ACCOUNT_ID = account
  let token
  try { token = JSON.parse(wrangler('auth', 'token', '--json')).token } catch {}
  assert(token, 'Missing Wrangler OAuth')
  return { account, token }
}
