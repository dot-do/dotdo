// Only read inventories. Never create a service token or inspect another project's keys.
import assert from 'node:assert/strict'
import { session } from './pipeline-session.mjs'

assert.deepEqual(process.argv.slice(2), ['--semantics'])
const { account, token } = await session()
const resources = {}
for (const kind of ['streams', 'sinks', 'pipelines']) {
  const url = 'https://api.cloudflare.com/client/v4/accounts/' + account + '/pipelines/v1/' + kind + '?per_page=100'
  const res = await fetch(url, { method: 'GET', headers: { authorization: 'Bearer ' + token },
    redirect: 'error', signal: AbortSignal.timeout(15000) })
  const reply = await res.json().catch(() => ({}))
  resources[kind] = res.ok && Array.isArray(reply.result)
    ? { status: res.status, count: reply.result_info?.total_count ?? reply.result.length }
    : { status: res.status, code: Number(reply.errors?.[0]?.code) || null }
}
const pairProvided = Boolean(process.env.R2_ACCESS_KEY_ID && process.env.R2_SECRET_ACCESS_KEY)
console.log(JSON.stringify({ checkedAt: new Date().toISOString(), account: 'Semantics.dev',
  resources, pairProvided, controlPlaneOnly: true, createdResources: 0, submittedRows: 0 }, null, 2))
