/**
 * @dotdo/do v4 - Base Durable Object with events + analytics built-in
 *
 * Every DO:
 * 1. Emits events to the Pipeline
 * 2. Can query its own analytics
 * 3. Has SQLite for local state
 */

import { Hono } from 'hono'
import { EventEmitter, createUsageEvent, type PipelineStream } from '@dotdo/events'
import { Analytics, InvalidAnalyticsQuery, SQLiteUsage, type QueryEngine } from '@dotdo/analytics'
import type { OrgId, Period, AnalyticsQuery, AnalyticsResult } from '@dotdo/types'

// ============================================================================
// Environment Types
// ============================================================================

export interface DOEnv {
  /** Cloudflare Pipeline Stream binding */
  EVENTS_PIPELINE?: PipelineStream
  /** Organization ID (can be set per-request) */
  ORG_ID?: string
}

// ============================================================================
// DO Options
// ============================================================================

export interface DOOptions {
  /** Organization ID override */
  orgId?: OrgId
  /** Custom query engine for analytics */
  queryEngine?: QueryEngine
  /** Disable event emission */
  disableEvents?: boolean
}

// ============================================================================
// Base DO Class
// ============================================================================

export abstract class DO implements DurableObject {
  /** Hono app for HTTP/RPC routing */
  protected app: Hono

  /** Durable Object state */
  protected ctx: DurableObjectState

  /** Environment bindings */
  protected env: DOEnv

  /** Event emitter → Cloudflare Pipeline */
  protected events: EventEmitter

  /** Analytics query interface */
  protected analytics: Analytics

  /** SQLite storage */
  protected get sql() {
    return this.ctx.storage.sql
  }

  constructor(ctx: DurableObjectState, env: DOEnv, options: DOOptions = {}) {
    this.ctx = ctx
    this.env = env
    this.app = new Hono()

    const orgId = options.orgId ?? (env.ORG_ID as OrgId | undefined)
    const doId = ctx.id.toString()
    const local = options.queryEngine ? undefined : new SQLiteUsage({ sql: this.sql, orgId, doId })
    this.events = new EventEmitter({
      pipeline: options.disableEvents ? undefined : env.EVENTS_PIPELINE,
      orgId, doId, doClass: this.constructor.name,
      onEvent: local && (event => local.record(event)),
      scheduleAlarm: typeof ctx.storage.setAlarm === 'function'
        ? (whenMs) => ctx.storage.setAlarm(whenMs)
        : undefined,
      waitUntil: typeof ctx.waitUntil === 'function'
        ? (promise) => ctx.waitUntil(promise)
        : undefined,
    })
    this.analytics = new Analytics({ orgId, doId, realtimeEngine: options.queryEngine ?? local })

    // Lifecycle event
    this.events.emit({
      type: 'lifecycle.activated',
      data: {
        action: 'activated',
        doId: ctx.id.toString(),
        doClass: this.constructor.name,
      },
    })

    // Set up routes
    this.setupRoutes()
  }

  /**
   * Override to add custom routes
   */
  protected setupRoutes(): void {
    // Health check
    this.app.get('/health', (c) => c.json({ ok: true }))

    // Analytics endpoint
    this.app.post('/analytics', async (c) => {
      const input = await c.req.json().catch(() => null)
      const { metrics, filters, groupBy, period } = input ?? {}
      if (!Array.isArray(metrics) || !metrics.length || !metrics.every(m => typeof m === 'string' && m) ||
          typeof period?.start !== 'string' || typeof period?.end !== 'string' ||
          (groupBy !== undefined && !['minute', 'hour', 'day', 'week', 'month'].includes(groupBy)) ||
          (filters !== undefined && (!filters || typeof filters !== 'object' || Array.isArray(filters)))) {
        return c.json({ error: 'Invalid analytics query' }, 400)
      }
      const start = new Date(period.start)
      const end = new Date(period.end)
      if (!(start < end)) return c.json({ error: 'Invalid analytics period' }, 400)
      try {
        return c.json(await this.analytics.query({ metrics, filters, groupBy, period: { start, end } }))
      } catch (error) {
        if (error instanceof InvalidAnalyticsQuery) return c.json({ error: error.message }, 400)
        throw error
      }
    })
  }

  /**
   * HTTP request handler
   */
  async fetch(request: Request): Promise<Response> {
    const start = Date.now()
    let success = true
    let error: string | undefined

    try {
      const response = await this.app.fetch(request)
      success = response.ok
      return response
    } catch (e) {
      success = false
      error = e instanceof Error ? e.message : String(e)
      throw e
    } finally {
      // Emit RPC event without blocking the response on pipeline delivery
      const duration = Date.now() - start
      const url = new URL(request.url)

      const emitted = this.events.emit({
        type: 'rpc.call',
        data: {
          method: `${request.method} ${url.pathname}`,
          duration,
          success,
          error,
        },
      }).catch((err) => {
        console.error('[DotdoDO] RPC event emit failed:', err)
      })
      if (typeof this.ctx.waitUntil === 'function') {
        this.ctx.waitUntil(emitted)
      }
    }
  }

  /**
   * Flush pending events before hibernation
   */
  async alarm(): Promise<void> {
    try {
      await this.events.flush()
    } catch (err) {
      console.error('[DotdoDO] Alarm flush failed:', err)
    }
  }

  // ============================================================================
  // Convenience Methods
  // ============================================================================

  /**
   * Get usage for a metric in a period
   */
  protected async getUsage(metric: string, period: Period): Promise<number> {
    return this.analytics.getUsage(metric, period)
  }

  /**
   * Query analytics
   */
  protected async queryAnalytics(query: AnalyticsQuery): Promise<AnalyticsResult> {
    return this.analytics.query(query)
  }

  /**
   * Record a usage event
   */
  protected async recordUsage(metric: string, value: number, unit?: string): Promise<void> {
    await this.events.emit(createUsageEvent({ metric, value, unit }))
  }

  /**
   * Record a custom event
   */
  protected async recordEvent<T>(type: string, data: T): Promise<void> {
    await this.events.emit({ type, data })
  }
}

// ============================================================================
// Re-exports
// ============================================================================

export { EventEmitter, type PipelineStream } from '@dotdo/events'
export { Analytics, type QueryEngine, analyticsQuery } from '@dotdo/analytics'
export type { Event, EventId, OrgId, AnalyticsQuery, AnalyticsResult, Period } from '@dotdo/types'
