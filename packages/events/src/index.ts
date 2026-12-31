/**
 * @dotdo/events v4 - Event emission to Cloudflare Pipelines
 * Core package - every DO uses this
 */

import type { Event, EventId, OrgId } from '@dotdo/types'

// ============================================================================
// Pipeline Binding Types (Cloudflare Pipelines)
// ============================================================================

/**
 * Cloudflare Pipeline Stream binding
 * @see https://developers.cloudflare.com/pipelines/streams/
 */
export interface PipelineStream {
  send(records: Record<string, unknown>[]): Promise<void>
  /** Legacy batch adapter. Native Pipeline bindings use send(records). */
  sendBatch?(messages: unknown[]): Promise<void>
}

// ============================================================================
// Event Emitter
// ============================================================================

export interface EventEmitterOptions {
  /** Pipeline stream binding */
  pipeline?: PipelineStream
  /** Persist the same event locally before queueing it for delivery. */
  onEvent?: (event: Event) => void | Promise<void>
  /** Organization ID for all events */
  orgId?: OrgId
  /** DO ID for correlation */
  doId?: string
  /** DO class name */
  doClass?: string
  /** Batch size before auto-flush */
  batchSize?: number
  /** Flush interval in ms */
  flushIntervalMs?: number
  /**
   * Schedule a Durable Object alarm to flush buffered events instead of keeping
   * a setTimeout timer alive (which prevents DO hibernation).
   */
  scheduleAlarm?: (whenMs: number) => void | Promise<void>
  /**
   * Optional ctx.waitUntil hook for non-blocking background flushes.
   */
  waitUntil?: (promise: Promise<unknown>) => void
  /**
   * Opt-in legacy setTimeout-based auto-flush for non-DO environments.
   * Defaults to false so Durable Objects can hibernate immediately when idle.
   */
  autoFlushTimer?: boolean
}

export class EventEmitter {
  private readonly options: EventEmitterOptions
  private buffer: Event[] = []
  private flushTimer?: ReturnType<typeof setTimeout>
  private alarmScheduled = false

  constructor(options: EventEmitterOptions) {
    this.options = { ...options }
  }

  /**
   * Emit a single event
   */
  async emit<T>(event: Omit<Event<T>, 'id' | 'timestamp' | 'orgId'> & { orgId?: OrgId }): Promise<EventId> {
    const { orgId, doId, doClass, onEvent, pipeline, batchSize = 100 } = this.options
    if (orgId !== undefined && event.orgId !== undefined && orgId !== event.orgId) {
      throw new Error('Conflicting event organization')
    }
    const id = crypto.randomUUID() as EventId
    const fullEvent: Event<T> = {
      ...event,
      id,
      timestamp: new Date(),
      orgId: event.orgId ?? orgId,
      metadata: {
        ...event.metadata,
        ...(doId !== undefined && { doId }),
        ...(doClass !== undefined && { doClass }),
      },
    }

    // Snapshot before local persistence so a rejected clone cannot partially record usage.
    const queued = pipeline && structuredClone(fullEvent)
    const persisted = onEvent?.(fullEvent)
    if (persisted) await persisted
    if (!queued) return id
    this.buffer.push(queued)

    if (this.buffer.length >= batchSize) {
      // Delivery may be retried. The event is already accepted under this id.
      await this.flush().catch(() => this.scheduleFlush())
    } else {
      this.scheduleFlush()
    }

    return id
  }

  /**
   * Emit a batch of events in one shot
   */
  async emitBatch<T>(events: Array<Omit<Event<T>, 'id' | 'timestamp' | 'orgId'> & { orgId?: OrgId }>): Promise<EventId[]> {
    if (events.length === 0) return []
    const { orgId, doId, doClass, onEvent, pipeline, batchSize = 100 } = this.options
    const ids: EventId[] = new Array(events.length)
    const queuedBatch: Event[] = []
    const now = new Date()

    // Validate orgId upfront before persisting or buffering any event
    for (let i = 0; i < events.length; i++) {
      const event = events[i]!
      if (orgId !== undefined && event.orgId !== undefined && orgId !== event.orgId) {
        throw new Error('Conflicting event organization')
      }
    }

    for (let i = 0; i < events.length; i++) {
      const event = events[i]!
      const id = crypto.randomUUID() as EventId
      const fullEvent: Event<T> = {
        ...event,
        id,
        timestamp: now,
        orgId: event.orgId ?? orgId,
        metadata: {
          ...event.metadata,
          ...(doId !== undefined && { doId }),
          ...(doClass !== undefined && { doClass }),
        },
      }
      const queued = pipeline ? structuredClone(fullEvent) : undefined
      const persisted = onEvent?.(fullEvent)
      if (persisted) await persisted
      ids[i] = id
      if (queued) queuedBatch.push(queued)
    }

    if (queuedBatch.length === 0) return ids
    this.buffer.push(...queuedBatch)

    if (this.buffer.length >= batchSize) {
      await this.flush().catch(() => this.scheduleFlush())
    } else {
      this.scheduleFlush()
    }

    return ids
  }

  /**
   * Flush buffered events to Pipeline
   */
  async flush(): Promise<void> {
    const { pipeline } = this.options
    if (!pipeline || this.buffer.length === 0) {
      this.alarmScheduled = false
      this.clearFlushTimer()
      return
    }

    const events = this.buffer.splice(0, this.buffer.length)
    this.clearFlushTimer()
    this.alarmScheduled = false

    try {
      if (pipeline.sendBatch) await pipeline.sendBatch(events)
      else await pipeline.send(events.map(event => ({ ...event, timestamp: event.timestamp.toISOString() })))
    } catch (error) {
      // On failure, put events back in buffer
      this.buffer.unshift(...events)
      throw error
    }
  }

  private scheduleFlush(): void {
    const { scheduleAlarm, waitUntil, autoFlushTimer, flushIntervalMs = 1000 } = this.options

    if (scheduleAlarm) {
      if (this.alarmScheduled) return
      this.alarmScheduled = true
      const scheduled = Promise.resolve(scheduleAlarm(Date.now() + flushIntervalMs)).catch((err) => {
        this.alarmScheduled = false
        console.error('[EventEmitter] Failed to schedule flush alarm:', err)
      })
      waitUntil?.(scheduled)
      return
    }

    if (!autoFlushTimer || this.flushTimer) return

    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined
      this.flush().catch(console.error)
    }, flushIntervalMs)
  }

  private clearFlushTimer(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = undefined
    }
  }

  /**
   * Get pending event count
   */
  get pendingCount(): number {
    return this.buffer.length
  }
}

// ============================================================================
// Standard Event Helpers
// ============================================================================

export function createRpcEvent(data: {
  method: string
  duration: number
  success: boolean
  error?: string
}): Omit<Event, 'id' | 'timestamp' | 'orgId'> {
  return {
    type: 'rpc.call',
    data,
  }
}

export function createCdcEvent(data: {
  operation: 'insert' | 'update' | 'delete'
  collection: string
  docId: string
  before?: unknown
  after?: unknown
}): Omit<Event, 'id' | 'timestamp' | 'orgId'> {
  return {
    type: 'cdc.change',
    data,
  }
}

export function createUsageEvent(data: {
  metric: string
  value: number
  unit?: string
}): Omit<Event, 'id' | 'timestamp' | 'orgId'> {
  return {
    type: 'usage.recorded',
    data,
  }
}

export function createLifecycleEvent(data: {
  action: 'created' | 'activated' | 'hibernated' | 'deleted'
  doId: string
  doClass: string
}): Omit<Event, 'id' | 'timestamp' | 'orgId'> {
  return {
    type: 'lifecycle.changed',
    data,
  }
}

// ============================================================================
// Re-exports
// ============================================================================

export type { Event, EventId, RpcEvent, CdcEvent, LifecycleEvent, UsageEvent } from '@dotdo/types'
