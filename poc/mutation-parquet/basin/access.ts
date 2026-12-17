import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { parseEnv } from 'node:util'
import { session } from '../transport/pipeline-session.mjs'

export function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

type Resource = Record<string, unknown> & { id: string, name: string }
function resource(value: unknown): value is Resource {
  return record(value) && typeof value.name === 'string' && typeof value.id === 'string'
}

async function request(url: string, token: string, method: string, payload?: unknown) {
  const response = await fetch(url, {
    method, redirect: 'error', signal: AbortSignal.timeout(30_000),
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  })
  const value: unknown = await response.json().catch(() => null)
  const body = record(value) ? value : {}
  const error = Array.isArray(body.errors) && body.errors[0]
  return {
    status: response.status,
    code: record(error) ? Number(error.code) || null : null,
    success: response.ok && body.success === true,
    result: body.result,
    total: record(body.result_info) ? body.result_info.total_count : undefined,
  }
}

export async function access() {
  const { account, token: control } = await session()
  const local = process.env.BASIN_ENV_FILE
  const auth = local ? parseEnv(await readFile(local, 'utf8')) : process.env
  const token = auth.WRANGLER_BASIN_SQL_AUTH_TOKEN ?? auth.CF_SEMANTICS_TOKEN
  assert(token, 'Provide the Semantics.dev Catalog / SQL credential via BASIN_ENV_FILE or environment')
  return basinClient(account, control, token)
}

export function basinClient(account: string, control: string, token: string) {
  const base = 'https://api.cloudflare.com/client/v4/accounts/' + account
  const catalog = '/r2-catalog/'
  const root = '/pipelines/v1/'

  async function api(path: string, method = 'GET', payload?: unknown) {
    const { success, status, code, result, total } = await request(base + path, control, method, payload)
    if (!success) throw Error(method + ' ' + path.split('/')[1] + ' HTTP ' + status + ' code ' + code)
    if (Array.isArray(result) && total != null) assert.equal(total, result.length, 'incomplete inventory')
    return result
  }

  async function list(kind: string) {
    const items = await api(root + kind + '?per_page=100')
    assert(Array.isArray(items) && items.every(resource), 'invalid inventory')
    return items
  }

  const endpoint = 'https://api.sql.cloudflarestorage.com/api/v1/accounts/' + account + '/basin-sql/query/'
  async function sql(bucket: string, query: string) {
    const { success, status, code, result } = await request(endpoint + bucket, token, 'POST', { query })
    if (!success) return { status, code, result: null }
    assert(record(result) && Array.isArray(result.rows) && result.rows.every(record), 'invalid SQL rows')
    assert(record(result.metrics), 'invalid SQL metrics')
    return { status, code, result: { rows: result.rows, metrics: result.metrics } }
  }
  return { account, token, control, api, sql, root, catalog, list }
}

if (import.meta.main) {
  assert.deepEqual(process.argv.slice(2), ['--semantics'])
  const { list, sql } = await access()
  const streams = await list('streams'), sinks = await list('sinks'), pipes = await list('pipelines')
  const probe = sinks.find(s => s.name === 'sb_poc_pipe_iceberg')
  console.log({ streams: streams.length, sinks: sinks.length, pipelines: pipes.length, iceberg: !!probe })
  assert(record(probe?.config) && probe.config.bucket === 'sb-poc-pipe' &&
    probe.config.namespace === 'sb' && probe.config.table_name === 'events')
  const r = await sql(probe.config.bucket, 'EXPLAIN SELECT COUNT(*) FROM sb.events')
  console.log({ status: r.status, code: r.code, explained: !!r.result })
}
