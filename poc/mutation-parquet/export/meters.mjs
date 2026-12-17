// Read-only analytics, restricted to the recent synthetic namespace from run.ts.
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { session } from '../transport/pipeline-session.mjs'

assert.deepEqual(process.argv.slice(2), ['--semantics'])
const dir = import.meta.dirname
const { namespace, start } = JSON.parse(await readFile(dir + '/../.local/probe-index.json'))
const elapsed = Date.now() - Date.parse(start)
assert(/^[0-9a-f]{32}$/.test(namespace) && elapsed >= 0 && elapsed < 86400000)
const { account, token } = await session()
const since = new Date(Math.floor(Date.parse(start) / 60000) * 60000 - 600000).toISOString()
const checked = new Date().toISOString()
const variables = { a: account, ns: namespace, s: since, u: checked }

// Cross-check the original equality filter against the minute aggregation
// used in the earlier K2 bench. Both select exactly one namespace.
const groups = (label, filter) => `
  ${label}Calls: durableObjectsInvocationsAdaptiveGroups(limit:100, filter:{${filter}}) {
    dimensions { objectId } sum { requests }
  }
  ${label}Usage: durableObjectsPeriodicGroups(limit:100, filter:{${filter}}) {
    dimensions { objectId } sum { rowsRead rowsWritten duration storageReadUnits storageWriteUnits }
  }`
const query = `query($a:String!, $ns:String!, $s:Time!, $u:Time!) {
  viewer { accounts(filter:{accountTag:$a}) {
    ${groups('exact', 'datetime_geq:$s, datetime_lt:$u, namespaceId:$ns')}
    ${groups('minute', 'datetimeMinute_geq:$s, datetimeMinute_lt:$u, namespaceId_in:[$ns]')}
    calls: durableObjectsInvocationsAdaptiveGroups(limit:1, filter:{datetime_geq:$s, datetime_lt:$u, namespaceId:$ns}) {
      sum { requests }
    }
    usage: durableObjectsPeriodicGroups(limit:1, filter:{datetime_geq:$s, datetime_lt:$u, namespaceId:$ns}) {
      sum { rowsRead rowsWritten duration }
    }
  } }
}`
const response = await fetch('https://api.cloudflare.com/client/v4/graphql', {
  method: 'POST', redirect: 'error', signal: AbortSignal.timeout(25000),
  headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
  body: JSON.stringify({ variables, query }),
})
const data = await response.json()
if (!response.ok || data.errors?.length) {
  console.error('Analytics query failed', response.status,
    data.errors?.map(e => e.message.replace(/[A-Za-z0-9_-]{20,}/g, '…').slice(0, 140)))
  process.exit(1)
}
const [result] = data.data.viewer.accounts
function merge(prefix) {
  const calls = result[prefix + 'Calls']
  const usage = result[prefix + 'Usage']
  const ids = new Set([...calls, ...usage].map(r => r.dimensions.objectId))
  return [...ids].map(id => {
    const c = calls.find(x => x.dimensions.objectId === id)
    const u = usage.find(x => x.dimensions.objectId === id)
    return { requests: c?.sum.requests ?? null, usage: u?.sum ?? null }
  }).sort((a, b) => (a.usage?.rowsWritten - b.usage?.rowsWritten) || (a.usage?.duration - b.usage?.duration))
}
const exact = merge('exact'), minute = merge('minute')
const table = exact.length >= minute.length ? exact : minute
// A missing object or missing aggregate is unknown, never a numeric zero.
const totals = { requests: result.calls[0]?.sum.requests ?? null, usage: result.usage[0]?.sum ?? null }
const complete = table.length === 8 && table.every(x => x.requests !== null && x.usage !== null) &&
  totals.requests !== null && totals.usage !== null
const report = { start, since, checked, exactObjects: exact.length, minuteObjects: minute.length,
  agree: JSON.stringify(exact) === JSON.stringify(minute), complete, totals, table }
const name = 'meters-' + Date.now() + '.json'
await writeFile(dir + '/' + name, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
console.log(name, JSON.stringify(report))
if (!complete) process.exitCode = 1
