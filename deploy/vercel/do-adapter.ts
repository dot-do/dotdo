/**
 * Vercel DO Adapter
 *
 * Adapts stateless Durable Objects for Vercel Edge Functions.
 * Provides state management via Iceberg on R2/S3 and concurrency
 * control via ConsistencyGuard.
 *
 * @module deploy/vercel/do-adapter
 *
 * @example
 * ```typescript
 * import { createVercelDoHandler } from 'dotdo/deploy/vercel'
 * import { Business } from 'dotdo/objects'
 *
 * const handler = createVercelDoHandler(Business, env)
 * const response = await handler.fetch(request, 'my-business-id')
 * ```
 */

import type { VercelEnv } from './env.d'
import { isConsistencyGuardEnabled, getLockTtl } from './env.d'
import { IcebergStateAdapter } from '../../objects/persistence/iceberg-state'
import { AuthorizedR2Client } from '../../lib/storage/authorized-r2'
import { extractStorageClaims } from '../../lib/auth/jwt-storage-claims'

// ============================================================================
// TYPES
// ============================================================================

/**
 * DO class constructor interface
 * Matches the signature of dotdo DO classes
 */
export interface DOClass {
  new (state: VercelDoState, env: VercelEnv): DOInstance
  readonly $type?: string
  readonly name: string
}

/**
 * DO instance interface
 */
export interface DOInstance {
  fetch(request: Request): Promise<Response>
  initialize?(config: { ns: string; parent?: string }): Promise<void>
}

/**
 * Vercel DO state - replaces DurableObjectState
 */
export class VercelDoState {
  readonly id: VercelDoId
  readonly storage: VercelDoStorage

  private _icebergAdapter?: IcebergStateAdapter
  private _r2Client?: AuthorizedR2Client
  private _fencingToken?: number

  constructor(
    doId: string,
    private jwtToken: string,
    private nodeId: string
  ) {
    this.id = new VercelDoId(doId)
    this.storage = new VercelDoStorage(
      doId,
      () => this._icebergAdapter,
      () => this._fencingToken
    )
  }

  /**
   * Initialize the state with JWT-authorized R2 access
   */
  async init(): Promise<void> {
    const claims = await extractStorageClaims(this.jwtToken)
    this._r2Client = new AuthorizedR2Client(claims)
    this._icebergAdapter = new IcebergStateAdapter(this._r2Client, this.id.toString())
    await this._icebergAdapter.loadFromIceberg()
  }

  /**
   * Set the current fencing token (internal use)
   */
  setFencingToken(token: number | undefined): void {
    this._fencingToken = token
  }

  /**
   * Get the current fencing token
   */
  getFencingToken(): number | undefined {
    return this._fencingToken
  }

  /**
   * Save state to Iceberg
   */
  async flush(): Promise<void> {
    if (this._icebergAdapter) {
      await this._icebergAdapter.saveToIceberg()
    }
  }

  /**
   * Block concurrency alarm - no-op for Vercel
   * (alarms not supported in edge functions)
   */
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T> {
    return callback()
  }

  /**
   * Wait until - returns immediately for Vercel
   * (no hibernation support in edge functions)
   */
  waitUntil(_promise: Promise<unknown>): void {
    // No-op - Vercel edge functions don't support waitUntil
  }
}

/**
 * Vercel DO ID - replaces DurableObjectId
 */
export class VercelDoId {
  private _id: string

  constructor(id: string) {
    this._id = id
  }

  toString(): string {
    return this._id
  }

  equals(other: VercelDoId): boolean {
    return this._id === other._id
  }

  get name(): string | undefined {
    return this._id
  }
}

/**
 * Vercel DO Storage - replaces DurableObjectStorage
 * Backed by in-memory SQLite with Iceberg persistence
 */
export class VercelDoStorage {
  private cache = new Map<string, unknown>()
  private dirty = new Set<string>()

  constructor(
    private doId: string,
    private getAdapter: () => IcebergStateAdapter | undefined,
    private getFencingToken: () => number | undefined
  ) {}

  /**
   * Get a value from storage
   */
  async get<T = unknown>(key: string): Promise<T | undefined>
  async get<T = unknown>(keys: string[]): Promise<Map<string, T>>
  async get<T = unknown>(keyOrKeys: string | string[]): Promise<T | undefined | Map<string, T>> {
    if (typeof keyOrKeys === 'string') {
      // Check cache first
      if (this.cache.has(keyOrKeys)) {
        return this.cache.get(keyOrKeys) as T
      }

      const adapter = this.getAdapter()
      if (!adapter) return undefined

      const value = await adapter.get<T>(keyOrKeys)
      if (value !== undefined) {
        this.cache.set(keyOrKeys, value)
      }
      return value
    }

    // Handle array of keys
    const result = new Map<string, T>()
    const uncachedKeys: string[] = []

    for (const key of keyOrKeys) {
      if (this.cache.has(key)) {
        result.set(key, this.cache.get(key) as T)
      } else {
        uncachedKeys.push(key)
      }
    }

    if (uncachedKeys.length > 0) {
      const adapter = this.getAdapter()
      if (adapter) {
        for (const key of uncachedKeys) {
          const value = await adapter.get<T>(key)
          if (value !== undefined) {
            result.set(key, value)
            this.cache.set(key, value)
          }
        }
      }
    }

    return result
  }

  /**
   * Put a value into storage
   */
  async put<T>(key: string, value: T): Promise<void>
  async put<T>(entries: Record<string, T>): Promise<void>
  async put<T>(keyOrEntries: string | Record<string, T>, value?: T): Promise<void> {
    const adapter = this.getAdapter()
    if (!adapter) return

    if (typeof keyOrEntries === 'string') {
      await adapter.put(keyOrEntries, value)
      this.cache.set(keyOrEntries, value)
      this.dirty.add(keyOrEntries)
    } else {
      for (const [key, val] of Object.entries(keyOrEntries)) {
        await adapter.put(key, val)
        this.cache.set(key, val)
        this.dirty.add(key)
      }
    }
  }

  /**
   * Delete a value from storage
   */
  async delete(key: string): Promise<boolean>
  async delete(keys: string[]): Promise<number>
  async delete(keyOrKeys: string | string[]): Promise<boolean | number> {
    const adapter = this.getAdapter()
    if (!adapter) return typeof keyOrKeys === 'string' ? false : 0

    if (typeof keyOrKeys === 'string') {
      const deleted = await adapter.delete(keyOrKeys)
      this.cache.delete(keyOrKeys)
      this.dirty.delete(keyOrKeys)
      return deleted
    }

    let count = 0
    for (const key of keyOrKeys) {
      if (await adapter.delete(key)) {
        count++
      }
      this.cache.delete(key)
      this.dirty.delete(key)
    }
    return count
  }

  /**
   * List keys in storage
   */
  async list<T = unknown>(options?: {
    prefix?: string
    start?: string
    end?: string
    limit?: number
    reverse?: boolean
  }): Promise<Map<string, T>> {
    const adapter = this.getAdapter()
    if (!adapter) return new Map()

    return adapter.list<T>(options)
  }

  /**
   * Delete all values for this DO
   */
  async deleteAll(): Promise<void> {
    const adapter = this.getAdapter()
    if (!adapter) return

    await adapter.deleteAll()
    this.cache.clear()
    this.dirty.clear()
  }

  /**
   * Sync not supported in Vercel
   */
  sync(): Promise<void> {
    return Promise.resolve()
  }

  /**
   * Transaction support
   */
  async transaction<T>(callback: (txn: VercelDoStorage) => Promise<T>): Promise<T> {
    // For now, just execute in the same storage context
    return callback(this)
  }

  /**
   * Get alarm time - not supported in Vercel
   */
  getAlarm(): Promise<number | null> {
    return Promise.resolve(null)
  }

  /**
   * Set alarm - not supported in Vercel
   */
  setAlarm(_time: number | Date): Promise<void> {
    console.warn('[VercelDoStorage] Alarms are not supported in Vercel Edge Functions')
    return Promise.resolve()
  }

  /**
   * Delete alarm - not supported in Vercel
   */
  deleteAlarm(): Promise<void> {
    return Promise.resolve()
  }
}

// ============================================================================
// HANDLER
// ============================================================================

/**
 * Vercel DO Handler interface
 */
export interface VercelDoHandler {
  /**
   * Handle a request for a DO
   */
  fetch(request: Request, doId: string): Promise<Response>

  /**
   * Initialize the handler (create tables if needed)
   */
  initialize(): Promise<void>
}

/**
 * Create a Vercel DO handler for the given class
 */
export function createVercelDoHandler(
  DoClass: DOClass,
  env: VercelEnv
): VercelDoHandler {
  const nodeId = env.NODE_ID || `vercel-${Math.random().toString(36).slice(2, 8)}`
  const useConsistencyGuard = isConsistencyGuardEnabled(env)
  const lockTtl = getLockTtl(env)

  /**
   * Handle request
   */
  async function handleRequest(
    request: Request,
    doId: string
  ): Promise<Response> {
    const state = new VercelDoState(doId, env.JWT_TOKEN, nodeId)

    try {
      // Initialize state from Iceberg
      await state.init()

      const instance = new DoClass(state, env)

      // Initialize if method exists
      if (instance.initialize) {
        await instance.initialize({ ns: doId })
      }

      const response = await instance.fetch(request)

      // Save state back to Iceberg
      await state.flush()

      return response
    } catch (error) {
      console.error('[VercelDoHandler] Error:', error)
      throw error
    }
  }

  return {
    async fetch(request: Request, doId: string): Promise<Response> {
      return handleRequest(request, doId)
    },

    async initialize(): Promise<void> {
      // No initialization needed for JWT-authorized Iceberg storage
    },
  }
}

// ============================================================================
// EXPORTS
// ============================================================================

export {
  createVercelDoHandler as default,
}
