import type { AnalyticsQuery, AnalyticsResult, Event, OrgId, Period } from '@dotdo/types'
import type { QueryEngine } from './index.js'

export type UsageInput = Omit<Event, 'timestamp'> & { timestamp: Date | string }

export interface UsageStorage {
  exec<Row extends Record<string, string | number | null>>(
    sql: string, ...bindings: (string | number)[]
  ): Iterable<Row>
}

export class InvalidAnalyticsQuery extends Error {}

const intervals = {
  minute: '%Y-%m-%d %H:%M',
  hour: '%Y-%m-%d %H',
  day: '%Y-%m-%d',
  week: '%Y-%W',
  month: '%Y-%m',
}

/** A DO sees its own usage. An organization meter aggregates across its DOs. */
export class SQLiteUsage implements QueryEngine {
  private readonly sql: UsageStorage
  private readonly orgId: string
  private readonly doId?: string
  private initialized = false

  constructor(options: { sql: UsageStorage; orgId?: OrgId; doId?: string }) {
    this.sql = options.sql
    this.orgId = options.orgId ?? ''
    this.doId = options.doId
  }

  init(): void {
    if (this.initialized) return
    const columns = [...this.sql.exec('PRAGMA table_info(usage_events)')]
    if (columns.length && !columns.some(column => column.name === 'org_id')) {
      const [row] = this.sql.exec('SELECT 1 FROM usage_events LIMIT 1')
      if (row) throw new Error('Unscoped usage_events must be migrated with an explicit organization before billing')
      this.sql.exec('ALTER TABLE usage_events RENAME TO usage_events_legacy')
    }
    this.sql.exec(`CREATE TABLE IF NOT EXISTS usage_events (
      org_id TEXT NOT NULL, do_id TEXT NOT NULL, event_id TEXT NOT NULL,
      metric TEXT NOT NULL, value REAL NOT NULL, timestamp INTEGER NOT NULL,
      PRIMARY KEY (org_id, event_id)
    )`)
    this.sql.exec('CREATE INDEX IF NOT EXISTS usage_period ON usage_events(org_id, timestamp, metric, value)')
    this.sql.exec('CREATE INDEX IF NOT EXISTS usage_do_period ON usage_events(org_id, do_id, timestamp, metric, value)')
    this.initialized = true
  }

  record(event: UsageInput): void {
    if (event.type !== 'usage.recorded') return
    const { metric, value } = (event.data ?? {}) as Record<string, unknown>
    const doId = event.metadata?.doId ?? this.doId ?? ''
    if ((event.orgId !== undefined && event.orgId !== this.orgId) ||
        (this.doId !== undefined && this.doId !== doId)) throw new Error('Conflicting usage scope')
    const time = event.timestamp
    const timestamp = time instanceof Date ? time.getTime() : Date.parse(time)
    if (!Number.isFinite(timestamp) || (typeof time === 'string' && new Date(timestamp).toISOString() !== time)) {
      throw new Error('Invalid usage timestamp')
    }
    if (typeof event.id !== 'string' || !event.id || typeof doId !== 'string' || typeof metric !== 'string' || !metric ||
        typeof value !== 'number' || !Number.isFinite(value)) throw new Error('Invalid usage event')

    this.init()
    const rows = this.sql.exec(`INSERT INTO usage_events (org_id, event_id, do_id, metric, value, timestamp)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(org_id, event_id) DO NOTHING RETURNING event_id`,
      this.orgId, event.id, doId, metric, value, timestamp)
    if ([...rows].length) return
    const [same] = this.sql.exec(`SELECT 1 FROM usage_events WHERE org_id = ? AND event_id = ?
      AND do_id = ? AND metric = ? AND value = ? AND timestamp = ?`,
      this.orgId, event.id, doId, metric, value, timestamp)
    if (!same) throw new Error('Conflicting usage event')
  }

  private totals(period: Period, metrics?: string[], groupBy?: AnalyticsQuery['groupBy']) {
    const start = period.start.getTime()
    const end = period.end.getTime()
    if (!(start < end)) throw new InvalidAnalyticsQuery('Invalid usage period')
    const where = ['org_id = ?', 'timestamp >= ?', 'timestamp < ?']
    const params: (string | number)[] = [this.orgId, start, end]
    if (this.doId !== undefined) {
      where.push('do_id = ?')
      params.push(this.doId)
    }
    if (metrics) {
      where.push(`metric IN (${metrics.map(() => '?').join(',')})`)
      params.push(...metrics)
    }
    const bucket = groupBy ? "strftime(?, timestamp / 1000.0, 'unixepoch')" : 'NULL'
    if (groupBy) params.unshift(intervals[groupBy])
    this.init()
    return this.sql.exec<{ bucket: string | null; metric: string; total: number }>(
      `SELECT ${bucket} AS bucket, metric, SUM(value) AS total FROM usage_events
       WHERE ${where.join(' AND ')} GROUP BY bucket, metric ORDER BY bucket DESC`, ...params)
  }

  getAllUsage(period: Period, metrics?: string[]): Record<string, number> {
    return Object.fromEntries([...this.totals(period, metrics)].map(row => [row.metric, row.total]))
  }

  async query({ metrics, period, groupBy, filters }: AnalyticsQuery): Promise<AnalyticsResult> {
    if (!Array.isArray(metrics) || !metrics.length || metrics.some(m => typeof m !== 'string' || !m) ||
        (groupBy !== undefined && (!Object.hasOwn(intervals, groupBy) || metrics.includes('bucket')))) {
      throw new InvalidAnalyticsQuery('Invalid usage query')
    }
    for (const [key, value] of Object.entries(filters ?? {})) {
      if (key === 'orgId' && value === this.orgId || key === 'doId' && value === this.doId) continue
      throw new InvalidAnalyticsQuery('Unsupported usage filter')
    }
    const empty = () => Object.fromEntries(metrics.map(metric => [metric, 0]))
    const groups = new Map<string | null, Record<string, unknown>>()
    if (!groupBy) groups.set(null, empty())
    for (const { bucket, metric, total } of this.totals(period, metrics, groupBy)) {
      if (!groups.has(bucket)) groups.set(bucket, { bucket, ...empty() })
      groups.get(bucket)![metric] = total
    }
    return { data: [...groups.values()], period, computedAt: new Date() }
  }

  capabilities() {
    return {
      name: 'db4-sqlite' as const, latencyProfile: 'hot' as const, maxMemoryMB: 128,
      supportsWindowFunctions: true, supportsCTE: true, supportsJSON: true,
    }
  }
}
