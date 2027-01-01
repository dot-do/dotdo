import type { AnalyticsQuery, AnalyticsResult, QueryEngine, QueryEngineCapabilities } from './index.js'

/** Build this configuration from authorized server state, never from request JSON. */
export interface R2SqlOptions {
  accountId: string
  bucket: string
  token: string
  namespace: string
  table: string
  scope: { tenant: string; ns: string; branch: string; environment: string; gen: number }
  fetch?: typeof fetch
}

/** Deduplicated counts and the engine's reported scan costs. */
export interface R2SqlResult extends AnalyticsResult {
  data: { mutations: number; type?: string }[]
  metrics: { bytes_scanned: number; files_scanned: number }
}

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error('R2 SQL: ' + message)
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && pattern.test(value)
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function integer(value: unknown): number {
  const n = matches(value, /^(0|[1-9]\d*)$/) ? Number(value) : value
  check(typeof n === 'number' && Number.isSafeInteger(n) && n >= 0, 'invalid count or metric')
  return n
}

const MAX_TYPES = 500

/** Read-only historical mutation counts over an append-only Basin Catalog Iceberg table. */
export class R2SqlEngine implements QueryEngine {
  readonly #token: string
  readonly #endpoint: string
  readonly #source: string
  readonly #tenant: string
  readonly #fetch: typeof fetch

  constructor({ accountId, bucket, token, namespace, table, scope, fetch: send }: R2SqlOptions) {
    check(matches(accountId, /^[a-f0-9]{32}$/), 'invalid account')
    check(matches(bucket, /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/), 'invalid bucket')
    check(matches(token, /^[\x21-\x7e]+$/), 'missing or invalid token')
    for (const key of [namespace, table]) {
      check(matches(key, /^[a-z_][a-z0-9_]{0,127}$/), 'invalid catalog identifier')
    }
    const { tenant, ns, environment, branch, gen } = scope
    for (const key of [tenant, ns, environment, branch]) {
      check(matches(key, /^[A-Za-z0-9_./:@%~-]{1,1024}$/), 'invalid scope')
    }
    check(Number.isSafeInteger(gen) && gen >= 0, 'invalid generation')
    this.#tenant = tenant
    this.#token = token
    this.#fetch = send ?? ((url, init) => fetch(url, init))
    this.#endpoint = `https://api.sql.cloudflarestorage.com/api/v1/accounts/${accountId}/basin-sql/query/${bucket}`
    this.#source = `FROM "${namespace}"."${table}"
      WHERE tenant = '${tenant}' AND ns = '${ns}' AND branch = '${branch}'
        AND environment = '${environment}' AND gen = ${gen}`
  }

  /** Describe the underlying Basin SQL engine. */
  capabilities(): QueryEngineCapabilities {
    return {
      name: 'r2-sql', latencyProfile: 'cold', maxMemoryMB: 0, // Server-managed, no client memory budget
      supportsWindowFunctions: true, supportsCTE: true, supportsJSON: false,
    }
  }

  /** Count distinct mutations in a half-open interval, optionally by type. */
  async query(q: AnalyticsQuery): Promise<R2SqlResult> {
    check(Array.isArray(q.metrics) && q.metrics.length === 1, 'expected one metric')
    const byType = q.metrics[0] === 'mutationsByType'
    check(byType || q.metrics[0] === 'mutations', 'unsupported metric')
    check(q.groupBy === undefined, 'unsupported time grouping')
    if (q.filters !== undefined) {
      check(record(q.filters), 'invalid filters')
      for (const [name, value] of Object.entries(q.filters)) {
        check(name === 'orgId' && (value === undefined || value === this.#tenant), 'unsupported filter or tenant')
      }
    }
    const { start, end } = q.period
    const from = Date.prototype.getTime.call(start)
    const to = Date.prototype.getTime.call(end)
    check(from < to, 'invalid period')
    // Retried deliveries share the same key and digest. Reject conflicting
    // versions instead of arbitrarily choosing a winner for a log position.
    const query = `WITH positions AS (
      SELECT obj, gen, seq, MIN("type") AS kind,
        CASE WHEN MIN(h) = MAX(h) AND MIN("type") = MAX("type") THEN 0 ELSE 1 END AS conflict_count
      ${this.#source} AND ts_ms >= ${from} AND ts_ms < ${to}
      GROUP BY obj, gen, seq
    )
    SELECT ${byType ? 'kind, ' : ''}COUNT(*) AS mutations, COALESCE(SUM(conflict_count), 0) AS conflicts
    FROM positions${byType ? ' GROUP BY kind ORDER BY kind LIMIT ' + (MAX_TYPES + 1) : ''}`
    const response = await this.#fetch(this.#endpoint, {
      method: 'POST', redirect: 'manual',
      headers: { Authorization: 'Bearer ' + this.#token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query }),
    })
    check(response.ok, 'HTTP ' + response.status)
    const body: unknown = await response.json()
    check(record(body) && body.success === true && record(body.result), 'query failed')
    const { rows, metrics } = body.result
    check(Array.isArray(rows) && record(metrics), 'invalid response')
    check(byType ? rows.length <= MAX_TYPES : rows.length === 1, 'unexpected group count')
    const data = rows.map(row => {
      check(record(row) && integer(row.conflicts) === 0, 'conflicting mutation')
      const mutations = integer(row.mutations)
      if (!byType) return { mutations }
      check(typeof row.kind === 'string' && row.kind.length > 0, 'invalid type')
      return { type: row.kind, mutations }
    })
    return {
      data, period: { start: new Date(from), end: new Date(to) }, computedAt: new Date(),
      metrics: { bytes_scanned: integer(metrics.bytes_scanned), files_scanned: integer(metrics.files_scanned) },
    }
  }
}
