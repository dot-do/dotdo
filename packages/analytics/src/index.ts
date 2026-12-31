/**
 * @dotdo/analytics v4 - Analytics query interface
 * Core package - every DO has analytics built-in
 */

import { InvalidAnalyticsQuery } from './usage.ts'
import type {
  AnalyticsQuery,
  AnalyticsResult,
  MaterializedView,
  Period,
  OrgId,
} from '@dotdo/types'

// ============================================================================
// Query Engine Interface
// ============================================================================

/**
 * Abstract query engine interface
 * Implementations: DuckDB WASM, db4 SQLite, R2 SQL
 */
export interface QueryEngine {
  /** Execute analytics query */
  query(q: AnalyticsQuery): Promise<AnalyticsResult>

  /** Get engine capabilities */
  capabilities(): QueryEngineCapabilities
}

export interface QueryEngineCapabilities {
  name: 'duckdb-wasm' | 'db4-sqlite' | 'r2-sql'
  maxMemoryMB: number
  supportsWindowFunctions: boolean
  supportsCTE: boolean
  supportsJSON: boolean
  latencyProfile: 'hot' | 'warm' | 'cold'
}

// ============================================================================
// Analytics Service
// ============================================================================

export interface AnalyticsOptions {
  /** Real-time query engine (typically db4 SQLite in DO) */
  realtimeEngine?: QueryEngine
  /** Historical query engine (typically DuckDB on R2) */
  historicalEngine?: QueryEngine
  /** Organization ID */
  orgId?: OrgId
  /** DO ID for scoping */
  doId?: string
}

interface RegisteredView {
  view: MaterializedView
  cached?: { result: AnalyticsResult; expiresAt: number }
  pending?: Promise<AnalyticsResult>
}

function shallowCloneResult(result: AnalyticsResult): AnalyticsResult {
  return {
    ...result,
    data: result.data.map(row => ({ ...row })),
    period: {
      start: new Date(result.period.start.getTime()),
      end: new Date(result.period.end.getTime()),
    },
    computedAt: new Date(result.computedAt.getTime()),
  }
}

export class Analytics {
  private readonly options: AnalyticsOptions
  private readonly materializedViews = new Map<string, RegisteredView>()

  constructor(options: AnalyticsOptions = {}) {
    this.options = { ...options }
  }

  private scoped(q: AnalyticsQuery, doId?: string): AnalyticsQuery {
    const { orgId } = this.options
    if (orgId === undefined && doId === undefined) return q
    const filters = { ...q.filters }
    for (const [key, value] of Object.entries({ orgId, doId })) {
      if (value === undefined) continue
      if (filters[key] !== undefined && filters[key] !== value) {
        throw new InvalidAnalyticsQuery('Query conflicts with configured ' + (key === 'orgId' ? 'organization' : 'doId'))
      }
      filters[key] = value
    }
    return { ...q, filters }
  }

  /**
   * Query real-time analytics (from DO SQLite)
   */
  async query(q: AnalyticsQuery): Promise<AnalyticsResult> {
    const { realtimeEngine, doId } = this.options
    if (!realtimeEngine) throw new Error('No real-time query engine configured')
    return realtimeEngine.query(this.scoped(q, doId))
  }

  /**
   * Query historical analytics (from R2 via DuckDB/R2 SQL)
   */
  async queryHistorical(q: AnalyticsQuery): Promise<AnalyticsResult> {
    const { historicalEngine } = this.options
    if (!historicalEngine) throw new Error('No historical query engine configured')
    return historicalEngine.query(this.scoped(q))
  }

  /**
   * Get a materialized view.
   * Defaults to a fast shallow copy (isolating top-level mutations without structuredClone overhead).
   * Pass `{ clone: false }` for a zero-copy frozen read-only view, or `{ clone: true }` for a deep structuredClone.
   */
  async getMaterialized(viewName: string, options?: { clone?: boolean }): Promise<AnalyticsResult> {
    const result = await this.readView(viewName, false)
    if (options?.clone === false) return result
    if (options?.clone === true) return structuredClone(result)
    return shallowCloneResult(result)
  }

  /**
   * Register a materialized view
   */
  registerMaterializedView(view: MaterializedView): void {
    this.materializedViews.set(view.name, { view })
  }

  /**
   * Refresh a materialized view
   */
  async refreshMaterializedView(viewName: string): Promise<void> {
    await this.readView(viewName, true)
  }

  private async readView(viewName: string, force: boolean): Promise<AnalyticsResult> {
    const entry = this.materializedViews.get(viewName)
    if (!entry) throw new Error(`Materialized view not found: ${viewName}`)
    if (entry.pending) return entry.pending
    const { view, cached } = entry
    if (!force && cached && Date.now() < cached.expiresAt) return cached.result

    entry.pending = this.query(view.query).then(result => {
      const cloned = structuredClone(result)
      for (const row of cloned.data) Object.freeze(row)
      Object.freeze(cloned.data)
      return Object.freeze(cloned)
    })
    try {
      const result = await entry.pending
      view.lastRefreshed = new Date()
      entry.cached = { result, expiresAt: view.lastRefreshed.getTime() + view.refreshInterval }
      return result
    } finally {
      entry.pending = undefined
    }
  }

  /**
   * Get usage for a specific metric in a period
   */
  async getUsage(metric: string, period: Period): Promise<number> {
    const values = await this.getMetrics([metric], period)
    return values[metric]
  }

  /**
   * Get multiple metrics
   */
  async getMetrics(metrics: string[], period: Period): Promise<Record<string, number>> {
    const { data } = await this.query({ metrics, period })
    const row = data[0] ?? {}
    return Object.fromEntries(metrics.map(metric => {
      const value = Object.hasOwn(row, metric) ? row[metric] ?? 0 : 0
      if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('Invalid metric: ' + metric)
      return [metric, value]
    }))
  }
}

// ============================================================================
// Query Builders
// ============================================================================

export class AnalyticsQueryBuilder {
  private _metrics: string[] = []
  private _period?: Period
  private _groupBy?: AnalyticsQuery['groupBy']
  private _filters: Record<string, unknown> = {}

  metrics(...metrics: string[]): this {
    this._metrics.push(...metrics)
    return this
  }

  period(start: Date, end: Date): this {
    this._period = { start, end }
    return this
  }

  lastHours(hours: number): this {
    const end = new Date()
    const start = new Date(end.getTime() - hours * 60 * 60 * 1000)
    return this.period(start, end)
  }

  lastDays(days: number): this {
    return this.lastHours(days * 24)
  }

  groupBy(interval: NonNullable<AnalyticsQuery['groupBy']>): this {
    this._groupBy = interval
    return this
  }

  filter(key: string, value: unknown): this {
    this._filters[key] = value
    return this
  }

  build(): AnalyticsQuery {
    if (!this._period) {
      throw new Error('Period is required')
    }
    if (this._metrics.length === 0) {
      throw new Error('At least one metric is required')
    }

    return {
      metrics: [...this._metrics],
      period: { start: new Date(this._period.start), end: new Date(this._period.end) },
      groupBy: this._groupBy,
      filters: Object.keys(this._filters).length > 0 ? { ...this._filters } : undefined,
    }
  }
}

export function analyticsQuery(): AnalyticsQueryBuilder {
  return new AnalyticsQueryBuilder()
}

// ============================================================================
// Re-exports
// ============================================================================

export type { AnalyticsQuery, AnalyticsResult, MaterializedView, Period } from '@dotdo/types'
export { R2SqlEngine, type R2SqlOptions, type R2SqlResult } from './r2-sql.ts'
export { SQLiteUsage, InvalidAnalyticsQuery, type UsageInput, type UsageStorage } from './usage.ts'
