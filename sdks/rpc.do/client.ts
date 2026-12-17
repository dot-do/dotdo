/**
 * @module rpc.do/client
 *
 * RPC client creation and proxy utilities for rpc.do.
 *
 * This module provides:
 *
 * - {@link createClient} - Create a typed proxy client for remote method invocation
 * - {@link createProxy} - Low-level utility for creating RPC-like proxies
 *
 * The client uses JavaScript Proxy to intercept property access and method calls,
 * converting them into RPC requests. It supports:
 *
 * - Flat APIs: `client.greet('World')`
 * - Nested APIs: `client.users.create({ name: 'Alice' })`
 * - ID-based access for capitalized entity types (custom transports): `$.Customer('id').notify()`
 * - Event handlers with registerEvent: `$.on.Customer.signup(handler)`
 * - Scheduling with registerSchedule: `$.every.Monday.at('9am')(handler)`
 *
 * @example Basic usage
 * ```typescript
 * import { createClient, FetchTransport } from 'rpc.do'
 *
 * interface MyAPI {
 *   greet(name: string): Promise<string>
 *   users: {
 *     create(user: User): Promise<{ id: string }>
 *     get(id: string): Promise<User>
 *   }
 * }
 *
 * const transport = new FetchTransport({ url: 'https://api.example.com' })
 * const client = createClient<MyAPI>('https://api.example.com', { transport })
 *
 * // Flat API call
 * const greeting = await client.greet('World')
 *
 * // Nested API call
 * const user = await client.users.create({ name: 'Alice' })
 * ```
 */

import type { RPCClientOptions } from './types'
import type { Transport } from './transport/types'
import { FetchTransport } from './transport/fetch'
import { fromSerializedError } from './errors'

// Import shared proxy utilities from @dotdo/utils
// These provide the core proxy patterns used across the codebase
import {
  createDeepRPCProxy,
  createEventProxy,
  createScheduleProxy,
  PROMISE_PROPS,
  type EventProxyOptions,
  type ScheduleProxyOptions,
} from '@dotdo/utils/proxy'

/**
 * Extended options for createClient with transport support
 * When transport is provided, url becomes optional
 */
export interface CreateClientOptions extends Partial<RPCClientOptions> {
  /** Custom transport for RPC communication */
  transport?: Transport
  /** Application-owned event handler registration for $.on */
  registerEvent?: EventProxyOptions['onRegister']
  /** Application-owned scheduling for $.every */
  registerSchedule?: ScheduleProxyOptions['onRegister']
}

interface ClientContext {
  on: unknown
  every: unknown
  bindEntities: boolean
  /** Cache for nested proxies keyed by path string */
  proxyCache: Map<string, unknown>
  /** Cache for reflection results (_types, _schema, md) */
  reflectionCache: Map<string, unknown>
}

/**
 * Symbol for Node.js custom inspect (console.log)
 */
const INSPECT_SYMBOL = Symbol.for('nodejs.util.inspect.custom')

/**
 * Well-known top-level resources exposed by the $ proxy
 */
const TOP_LEVEL_KEYS = ['on', 'every', '_types', '_schema', 'md', 'send', 'try', 'do']

/**
 * Methods that should have their results cached
 */
const CACHEABLE_METHODS = new Set(['_types', '_schema', 'md'])

/**
 * Create an inspect function for a given path
 */
function createInspectFunction(path: string[]): () => string {
  return () => {
    if (path.length === 0) {
      return `$ { on, every, _types, _schema, md, send, try, do }`
    }
    return `$.${path.join('.')}`
  }
}

async function invoke(
  transport: Transport,
  context: ClientContext,
  path: string[],
  args: unknown[],
  boundId?: string
): Promise<unknown> {
  const method = path.join('.')
  const cacheable = path.length === 1 && args.length === 0 && CACHEABLE_METHODS.has(method)
  if (cacheable && context.reflectionCache.has(method)) {
    return context.reflectionCache.get(method)
  }

  const response = await transport.send({
    method,
    args: boundId === undefined ? args : [boundId, ...args],
  })
  if (response.error) throw fromSerializedError(response.error)
  if (cacheable) context.reflectionCache.set(method, response.result)
  return response.result
}

/**
 * Create a nested proxy that tracks the property path and supports ID binding
 * This supports:
 * - Flat APIs (client.greet())
 * - Nested APIs (client.users.create())
 * - ID-based entity access ($.Customer('id').method())
 *
 * Uses caching to avoid creating duplicate proxies for the same path
 */
function createNestedProxyWithTransport(
  transport: Transport,
  context: ClientContext,
  path: string[] = [],
  boundId?: string
): unknown {
  // Generate cache key - but only cache proxies without bound IDs
  // Entity-bound proxies ($.Customer('id')) should not be cached as IDs are dynamic
  const cacheKey = boundId === undefined ? `proxy:${path.join('.')}` : null
  if (cacheKey) {
    const cached = context.proxyCache.get(cacheKey)
    if (cached !== undefined) return cached
  }

  // Create inspect function for this path
  const inspectFn = createInspectFunction(path)

  // Target object with the inspect symbol pre-defined
  // This is needed because Proxy get trap can't return functions for symbols in some cases
  const target = Object.assign(() => {}, {
    [INSPECT_SYMBOL]: inspectFn,
  })

  const proxy = new Proxy(target, {
    get(_, prop: string | symbol) {
      // Handle the custom inspect symbol for console.log($)
      if (prop === INSPECT_SYMBOL) {
        return inspectFn
      }

      if (typeof prop === 'symbol' || PROMISE_PROPS.has(prop)) return undefined

      // Special namespace: $.on for event handlers
      if (path.length === 0 && prop === 'on') {
        return context.on
      }

      // Special namespace: $.every for scheduling
      if (path.length === 0 && prop === 'every') {
        return context.every
      }

      // Return a nested proxy for property access
      return createNestedProxyWithTransport(transport, context, [...path, prop], boundId)
    },

    // Handle Object.keys($) and for...in enumeration
    ownKeys(_) {
      if (path.length === 0) {
        return TOP_LEVEL_KEYS
      }
      // Nested proxies don't enumerate
      return []
    },

    // Required for ownKeys to work correctly
    getOwnPropertyDescriptor(_, prop) {
      if (path.length === 0 && typeof prop === 'string' && TOP_LEVEL_KEYS.includes(prop)) {
        return {
          configurable: true,
          enumerable: true,
          value: undefined,
        }
      }
      return undefined
    },

    apply(_, __, args: unknown[]) {
      // Reserve capitalized names for Entity('id').method(). Calls like greet('World')
      // must reach the transport immediately.
      if (context.bindEntities && path.length === 1 && /^[A-Z]/.test(path[0]!) && args.length === 1 && typeof args[0] === 'string') {
        return createNestedProxyWithTransport(transport, context, path, args[0])
      }

      return invoke(transport, context, path, args, boundId)
    },
  })

  // Cache the proxy if we have a cache key
  if (cacheKey) {
    context.proxyCache.set(cacheKey, proxy)
  }

  return proxy
}

/**
 * Creates a typed proxy client that forwards method calls via RPC.
 *
 * The client intercepts method calls and sends them as JSON-RPC requests to the
 * specified URL. It supports:
 * - Flat APIs: `client.greet('World')`
 * - Nested APIs: `client.users.create({ name: 'Alice' })`
 * - ID-based access for capitalized entity types (custom transports): `$.Customer('id').method()`
 * - Event handlers with registerEvent: `$.on.Customer.signup(handler)`
 * - Scheduling with registerSchedule: `$.every.Monday.at('9am')(handler)`
 * - Configurable timeout via AbortSignal
 *
 * @example
 * ```typescript
 * interface MyAPI {
 *   greet(name: string): Promise<string>
 *   users: {
 *     create(user: User): Promise<{ id: string }>
 *   }
 * }
 *
 * const client = createClient<MyAPI>({ url: 'https://api.example.com' })
 * const greeting = await client.greet('World')
 * const user = await client.users.create({ name: 'Alice' })
 * ```
 *
 * @param urlOrOptions - URL string or configuration options
 * @param options - Additional options when first arg is URL string
 * @returns A typed proxy that forwards method calls via RPC
 *
 * @see {@link FetchTransport} for HTTP-based transport
 * @see {@link WebSocketTransport} for real-time transport
 * @see {@link AuthTransport} for authenticated transport
 * @since 0.0.1
 */
export function createClient<T extends object>(
  urlOrOptions: string | CreateClientOptions,
  options?: CreateClientOptions
): T {
  const config = typeof urlOrOptions === 'string'
    ? { ...options, url: urlOrOptions }
    : { ...urlOrOptions, ...options }

  const transport = config.transport ?? (config.url && new FetchTransport({ ...config, url: config.url }))
  if (!transport) throw new Error('A url or transport is required')

  const proxyCache = new Map<string, unknown>()
  return createNestedProxyWithTransport(transport, {
    on: createEventProxy({
      cache: proxyCache,
      onRegister: config.registerEvent ?? (() => { throw new Error('$.on requires registerEvent') }),
    }),
    every: createScheduleProxy({
      cache: proxyCache,
      onRegister: config.registerSchedule ?? (() => { throw new Error('$.every requires registerSchedule') }),
    }),
    bindEntities: config.transport !== undefined,
    proxyCache,
    reflectionCache: new Map(),
  }) as T
}

/**
 * Creates a generic proxy that wraps a handler function.
 *
 * This is a low-level utility for creating RPC-like proxies where each
 * property access and method call is handled by the provided handler.
 * Uses the shared createDeepRPCProxy utility.
 *
 * @example
 * ```typescript
 * const proxy = createProxy((path, args) => {
 *   console.log(`Called ${path.join('.')} with`, args)
 *   return Promise.resolve({ success: true })
 * })
 *
 * await proxy.users.create({ name: 'Alice' })
 * // Logs: Called users.create with [{ name: 'Alice' }]
 * ```
 *
 * @param handler - Function to handle method calls
 * @returns A proxy object
 *
 * @see {@link createClient} for the high-level typed client
 * @since 0.0.1
 */
export function createProxy(
  handler: (path: string[], args: unknown[]) => Promise<unknown>
): object {
  return createDeepRPCProxy<object>({ invoke: handler })
}
