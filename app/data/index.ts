// Data Layer - Dual-Mode (REST/TanStack DB) Data Client
// Provides abstraction for data fetching with REST and real-time WebSocket sync

import { createScopedLogger, LogLevel } from '../../utils/logger'

const logger = createScopedLogger({ level: LogLevel.INFO, prefix: '[DataClient]' })

export type DataMode = 'rest' | 'tanstack-db'

export interface DataClientOptions {
  /** Data mode - REST or TanStack DB (WebSocket sync) */
  mode: DataMode
  /** Base URL for API (http/https for REST, ws/wss for WebSocket) */
  baseUrl: string
  /** Request timeout in milliseconds (default: 30000) */
  timeout?: number
  /** Enable optimistic updates (default: false) */
  optimistic?: boolean
  /** Enable client-side caching (default: false) */
  cache?: boolean
  /** Authentication token */
  token?: string
}

export interface Thing {
  $id: string
  $type: string
  [key: string]: unknown
}

export interface UpdateMessage {
  type: 'create' | 'update' | 'delete' | 'broadcast'
  resource: string
  id?: string
  data?: Thing
}

export type UpdateListener = (update: UpdateMessage) => void

/**
 * Data client for fetching and syncing data
 * Supports both REST mode and real-time TanStack DB mode
 */
export interface DataClient {
  /** Get a single item by ID */
  get(resource: string, id: string): Promise<Thing>

  /** List items in a resource */
  list(resource: string, query?: Record<string, unknown>): Promise<Thing[]>

  /** Create a new item */
  create(resource: string, data: Record<string, unknown>): Promise<Thing>

  /** Update an existing item */
  update(resource: string, id: string, data: Record<string, unknown>): Promise<Thing>

  /** Delete an item */
  delete(resource: string, id: string): Promise<void>

  /** Subscribe to real-time updates (TanStack DB mode) */
  onUpdate(listener: UpdateListener): () => void

  /** Get current mode */
  getMode(): DataMode

  /** Switch mode at runtime */
  setMode(mode: DataMode): void

  /** Disconnect WebSocket (if connected) */
  disconnect(): void

  /** Invalidate cache for a resource */
  invalidateCache(resource: string, id?: string): void
}

/**
 * Requests are sent once. A closed socket rejects in-flight writes, since
 * retrying them over HTTP could apply the same write twice.
 */
class SyncSocket {
  private socket: WebSocket | null = null
  private reconnectTimer?: ReturnType<typeof setTimeout>
  private attempts = 0
  private counter = 0
  private pending = new Map<string, {
    resolve: (data: unknown) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
  }>()

  constructor(
    private readonly url: string,
    private readonly timeout: number,
    private readonly broadcast: UpdateListener,
  ) {
    this.connect()
  }

  private connect(): void {
    const socket = new WebSocket(this.url)
    this.socket = socket
    socket.onopen = () => { this.attempts = 0 }
    socket.onclose = () => {
      this.disconnect()
      if (this.attempts < 5) {
        const delay = Math.min(1000 * 2 ** ++this.attempts, 30000)
        this.reconnectTimer = setTimeout(() => this.connect(), delay)
      }
    }
    socket.onmessage = event => {
      let message: UpdateMessage | { requestId: string; data?: unknown; error?: string | { message?: string } }
      try {
        message = JSON.parse(event.data)
      } catch (error) {
        logger.error('Failed to parse WebSocket message:', error)
        return
      }
      if (!message || typeof message !== 'object') return
      if ('requestId' in message) {
        const request = this.pending.get(message.requestId)
        if (!request) return
        clearTimeout(request.timer)
        this.pending.delete(message.requestId)
        if (message.error != null) {
          const error = typeof message.error === 'string' ? message.error : message.error.message
          request.reject(new Error(error || 'WebSocket request failed'))
        } else {
          request.resolve(message.data)
        }
      } else if (message.type === 'broadcast') {
        this.broadcast(message)
      }
    }
  }

  // Let the caller use REST while the socket is unavailable.
  request<T>(message: Record<string, unknown>): Promise<T> | undefined {
    const socket = this.socket
    if (!socket || socket.readyState !== WebSocket.OPEN) return
    return new Promise<T>((resolve, reject) => {
      const requestId = `req-${++this.counter}`
      const timer = setTimeout(() => {
        this.pending.delete(requestId)
        reject(new Error('Request timeout'))
      }, this.timeout)
      this.pending.set(requestId, { resolve: data => resolve(data as T), reject, timer })
      try {
        socket.send(JSON.stringify({ ...message, requestId }))
      } catch (error) {
        this.pending.delete(requestId)
        clearTimeout(timer)
        reject(error)
      }
    })
  }

  disconnect(): void {
    clearTimeout(this.reconnectTimer)
    if (this.socket) {
      this.socket.onclose = this.socket.onmessage = this.socket.onopen = null
      this.socket.close()
      this.socket = null
    }
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer)
      reject(new Error('WebSocket disconnected'))
    }
    this.pending.clear()
  }
}

function itemPath(resource: string, id: string): string {
  return `${resource}/${encodeURIComponent(id)}`
}

class DualModeClient implements DataClient {
  private readonly baseUrl: string
  private readonly timeout: number
  private cache = new Map<string, Promise<Thing>>()
  private readonly listeners = new Set<UpdateListener>()
  private socket: SyncSocket | null = null
  private optimisticCounter = 0

  constructor(private readonly options: DataClientOptions) {
    this.baseUrl = options.baseUrl.replace(/^ws(s?):/, 'http$1:').replace(/\/$/, '')
    this.timeout = options.timeout ?? 30000
    this.setMode(options.mode)
  }

  getMode(): DataMode {
    return this.socket ? 'tanstack-db' : 'rest'
  }

  setMode(mode: DataMode): void {
    if (mode === this.getMode()) return
    this.disconnect()
    this.cache = new Map()
    this.socket = mode === 'rest' ? null : new SyncSocket(
      `${this.baseUrl.replace(/^http(s?):/, 'ws$1:')}/sync`,
      this.timeout,
      update => {
        this.invalidateCache(update.resource, update.id)
        this.notify(update)
      },
    )
  }

  disconnect(): void {
    this.socket?.disconnect()
  }

  onUpdate(listener: UpdateListener): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private notify(update: UpdateMessage): void {
    this.listeners.forEach(listener => listener(update))
  }

  invalidateCache(resource: string, id?: string): void {
    if (id !== undefined) {
      this.cache.delete(itemPath(resource, id))
    } else {
      for (const key of this.cache.keys()) {
        if (key.startsWith(`${resource}/`)) this.cache.delete(key)
      }
    }
  }

  private async rest(path: string, method: string, data?: Record<string, unknown>): Promise<Response> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (this.options.token) headers['Authorization'] = `Bearer ${this.options.token}`
    const response = await fetch(`${this.baseUrl}/${path}`, {
      method,
      headers,
      ...(data && { body: JSON.stringify(data) }),
      signal: AbortSignal.timeout(this.timeout),
    })
    if (!response.ok) {
      const error = await response.json().catch(() => null) as { error?: string } | null
      throw new Error(error?.error || `HTTP ${response.status}: ${response.statusText}`)
    }
    return response
  }

  async get(resource: string, id: string): Promise<Thing> {
    const key = itemPath(resource, id)
    const request = this.socket?.request<Thing>({ type: 'get', resource, id })
    const cached = this.cache.get(key)
    if (!request && cached) return structuredClone(await cached)

    return this.track(key, request ?? this.rest(key, 'GET').then(res => res.json() as Promise<Thing>))
  }

  // Store the promise before waiting so an old read or write completing late
  // cannot replace a newer cache entry or cross a change of mode.
  private async track(key: string, pending: Promise<Thing>): Promise<Thing> {
    if (!this.options.cache) return pending
    const cache = this.cache
    cache.set(key, pending)
    try {
      return structuredClone(await pending)
    } catch (error) {
      if (cache.get(key) === pending) cache.delete(key)
      throw error
    }
  }

  async list(resource: string, query?: Record<string, unknown>): Promise<Thing[]> {
    const request = this.socket?.request<Thing[]>({ type: 'list', resource, data: query })
    if (request) return request
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(query ?? {})) params.set(key, String(value))
    const path = params.size ? `${resource}?${params}` : resource
    return (await this.rest(path, 'GET')).json()
  }

  async create(resource: string, data: Record<string, unknown>): Promise<Thing> {
    const request = this.socket?.request<Thing>({ type: 'create', resource, data })
    const cache = this.cache
    const created = (request ?? this.rest(resource, 'POST', data).then(res => res.json() as Promise<Thing>))
      .then(thing => {
        const key = itemPath(resource, thing.$id)
        if (this.options.cache && !cache.has(key)) cache.set(key, Promise.resolve(structuredClone(thing)))
        return thing
      })
    if (request || !this.options.optimistic) return created

    created.then(thing => {
      if (cache === this.cache) this.notify({ type: 'create', resource, data: thing })
    })
      .catch(error => logger.error('Optimistic create failed:', error))
    return { $id: `optimistic-${++this.optimisticCounter}`, $type: resource, ...data }
  }

  async update(resource: string, id: string, data: Record<string, unknown>): Promise<Thing> {
    const key = itemPath(resource, id)
    const request = this.socket?.request<Thing>({ type: 'update', resource, id, data })
    return this.track(key, request ?? this.rest(key, 'PUT', data).then(res => res.json() as Promise<Thing>))
  }

  async delete(resource: string, id: string): Promise<void> {
    const cache = this.cache
    const key = itemPath(resource, id)
    await (this.socket?.request<void>({ type: 'delete', resource, id }) ?? this.rest(key, 'DELETE'))
    cache.delete(key)
  }
}

/**
 * Create a data client with the specified options
 *
 * @example
 * ```typescript
 * // REST mode
 * const client = createDataClient({
 *   mode: 'rest',
 *   baseUrl: 'https://api.example.com.ai',
 * })
 *
 * // TanStack DB mode with WebSocket sync
 * const client = createDataClient({
 *   mode: 'tanstack-db',
 *   baseUrl: 'wss://api.example.com.ai',
 * })
 *
 * // With optimistic updates
 * const client = createDataClient({
 *   mode: 'rest',
 *   baseUrl: 'https://api.example.com.ai',
 *   optimistic: true,
 * })
 * ```
 */
export function createDataClient(options: DataClientOptions): DataClient {
  return new DualModeClient(options)
}

