/**
 * @dotdo/api v4 - HTTP routes and auth middleware
 */

import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { logger } from 'hono/logger'
import type { MiddlewareHandler } from 'hono'

// ============================================================================
// API Factory
// ============================================================================

export interface APIOptions {
  /** Enable CORS */
  cors?: boolean
  /** Enable request logging */
  logging?: boolean
  /** Custom error handler */
  onError?: (error: Error) => Response
}

export function createAPI(options: APIOptions = {}): Hono {
  const app = new Hono()

  // Middleware
  if (options.cors !== false) {
    app.use('*', cors())
  }

  if (options.logging) {
    app.use('*', logger())
  }

  // Error handling
  app.onError((error, c) => {
    console.error('API Error:', error)

    if (options.onError) {
      return options.onError(error)
    }

    return c.json(
      {
        error: error.name,
        message: error.message,
      },
      500
    )
  })

  return app
}

// ============================================================================
// Auth Middleware
// ============================================================================

export interface AuthContext {
  userId?: string
  orgId?: string
  roles?: string[]
  token?: string
}

export interface AuthOptions {
  /** Header name for auth token */
  header?: string
  /** Token validation function */
  validate: (token: string) => Promise<AuthContext | null>
  /** Allow unauthenticated requests */
  optional?: boolean
}

export function auth(options: AuthOptions): MiddlewareHandler {
  const headerName = options.header ?? 'Authorization'

  return async (c, next) => {
    const authHeader = c.req.header(headerName)

    if (!authHeader) {
      if (options.optional) {
        c.set('auth', {} as AuthContext)
        return next()
      }
      return c.json({ error: 'Unauthorized', message: 'Missing authorization header' }, 401)
    }

    // Extract token (Bearer or raw)
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : authHeader

    try {
      const context = await options.validate(token)

      if (!context) {
        return c.json({ error: 'Unauthorized', message: 'Invalid token' }, 401)
      }

      c.set('auth', context)
      return next()
    } catch (error) {
      return c.json({ error: 'Unauthorized', message: 'Token validation failed' }, 401)
    }
  }
}

/**
 * Get auth context from request
 */
export function getAuth(c: { get: (key: string) => unknown }): AuthContext {
  return (c.get('auth') as AuthContext) ?? {}
}

/**
 * Require specific role
 */
export function requireRole(role: string): MiddlewareHandler {
  return async (c, next) => {
    const authContext = getAuth(c)

    if (!authContext.roles?.includes(role)) {
      return c.json(
        {
          error: 'Forbidden',
          message: `Role '${role}' required`,
        },
        403
      )
    }

    return next()
  }
}

// ============================================================================
// Rate Limiting
// ============================================================================

export interface RateLimitOptions {
  /** Max requests per window */
  max: number
  /** Window size in ms */
  windowMs: number
  /** Key function (default: IP) */
  keyFn?: (c: { req: { header: (name: string) => string | undefined } }) => string
  /** Shared stores use clock-aligned windows. Local windows start on each key's first request. */
  store?: RateLimitStore
}

export interface RateLimitStore {
  /** Return zero for a missing or expired key. */
  get(key: string): Promise<number>
  set(key: string, value: number, ttlMs: number): Promise<void>
}

function localCounter(windowMs: number) {
  const entries = new Map<string, { count: number; expires: number }>()
  return (key: string, now: number) => {
    // First-hit windows have a fixed duration, so insertion order is expiry order.
    for (const [id, entry] of entries) {
      if (entry.expires > now) break
      entries.delete(id)
    }
    let entry = entries.get(key)
    if (!entry) {
      entry = { count: 0, expires: now + windowMs }
      entries.set(key, entry)
    }
    return { count: ++entry.count, expires: entry.expires }
  }
}

// Serialize read-modify-write for each store and key within this isolate.
// A get/set store cannot guarantee atomic increments across isolates.
const pendingWrites = new WeakMap<RateLimitStore, Map<string, Promise<number>>>()

function sharedCounter(store: RateLimitStore, windowMs: number) {
  let pending = pendingWrites.get(store)
  if (!pending) {
    pending = new Map()
    pendingWrites.set(store, pending)
  }
  return async (id: string, now: number) => {
    // The store returns only a count, so derive a common reset time from the clock.
    const expires = now - now % windowMs + windowMs
    const key = `ratelimit:${windowMs}:${expires}:${id}`
    const increment = async () => {
      const count = (await store.get(key)) + 1
      await store.set(key, count, expires - now)
      return count
    }
    const previous = pending.get(key)
    const write = previous ? previous.then(increment, increment) : increment()
    pending.set(key, write)
    try {
      return { count: await write, expires }
    } finally {
      if (pending.get(key) === write) pending.delete(key)
    }
  }
}

export function rateLimit({ max, windowMs, keyFn, store }: RateLimitOptions): MiddlewareHandler {
  if (!Number.isSafeInteger(windowMs) || windowMs <= 0) throw new RangeError('windowMs must be a positive integer')
  const increment = store ? sharedCounter(store, windowMs) : localCounter(windowMs)

  return async (c, next) => {
    const key = keyFn ? keyFn(c) : c.req.header('CF-Connecting-IP') ?? 'unknown'
    const now = Date.now()
    const { count, expires } = await increment(key, now)

    c.header('X-RateLimit-Limit', String(max))
    c.header('X-RateLimit-Remaining', String(Math.max(0, max - count)))
    c.header('X-RateLimit-Reset', String(Math.ceil(expires / 1000)))

    if (count > max) {
      return c.json(
        {
          error: 'Too Many Requests',
          message: 'Rate limit exceeded',
          retryAfter: Math.ceil((expires - now) / 1000),
        },
        429
      )
    }

    return next()
  }
}

// ============================================================================
// Request ID
// ============================================================================

export function requestId(): MiddlewareHandler {
  return async (c, next) => {
    const id = c.req.header('X-Request-ID') ?? crypto.randomUUID()
    c.set('requestId', id)
    c.res.headers.set('X-Request-ID', id)
    return next()
  }
}

// ============================================================================
// Response Helpers
// ============================================================================

export function jsonResponse<T>(data: T, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

export function errorResponse(error: string, message: string, status = 400): Response {
  return jsonResponse({ error, message }, status)
}

// ============================================================================
// Re-exports
// ============================================================================

export { Hono } from 'hono'
export { cors } from 'hono/cors'
export { logger } from 'hono/logger'
export type { Context, MiddlewareHandler } from 'hono'
