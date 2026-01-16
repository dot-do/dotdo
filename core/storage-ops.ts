/**
 * Storage Operations Module - Thing CRUD operations
 *
 * This module contains:
 * - Thing CRUD operations (create, read, update, delete, list)
 * - SQLite persistence for things
 * - Event emission on thing changes
 * - Query validation and filtering
 */

import {
  assertValidCreateThingInput,
  ThingValidationError,
} from '../lib/validation/thing-validation'
import {
  validateWhereClause,
  matchesWhere,
  buildSqlWhereClause,
  QueryValidationError,
} from './query-validation'
import { generateThingId } from './event-system'
import type { ThingData } from '../types'

// ============================================================================
// Types
// ============================================================================

/**
 * Interface for event emission (used by ThingStore)
 */
export interface EventEmitter {
  send(eventType: string, data: unknown): string
}

/**
 * Query options for listing things
 */
export interface ThingQueryOptions {
  where?: Record<string, unknown>
  limit?: number
  offset?: number
  /** Field selection - only include these fields in results */
  select?: string[]
  /** Field exclusion - exclude these fields from results */
  exclude?: string[]
  /** Sorting - single field or array for multi-field sorting */
  orderBy?: Record<string, 'asc' | 'desc'> | Array<Record<string, 'asc' | 'desc'>>
  /** Include soft-deleted items */
  includeDeleted?: boolean
}

/**
 * Options for update operations
 */
export interface UpdateOptions {
  /** Expected version for optimistic concurrency control */
  $expectedVersion?: number
  /** Conditional update - only apply if these field values match */
  $ifMatch?: Record<string, unknown>
  /** Atomic increment for numeric fields */
  $inc?: Record<string, number>
}

/**
 * Errors for optimistic concurrency control
 */
export class VersionConflictError extends Error {
  constructor(expected: number, actual: number) {
    super(`Version conflict: expected version ${expected}, but found version ${actual}`)
    this.name = 'VersionConflictError'
  }
}

export class ConditionFailedError extends Error {
  constructor(field: string, expected: unknown, actual: unknown) {
    super(`Condition failed: ${field} expected ${JSON.stringify(expected)}, but found ${JSON.stringify(actual)}`)
    this.name = 'ConditionFailedError'
  }
}

// ============================================================================
// Thing Store Class
// ============================================================================

/**
 * ThingStore handles Thing CRUD operations with SQLite persistence
 * This is a helper class that DOCore uses to manage Things
 */
export class ThingStore {
  private things: Map<string, ThingData> = new Map()

  constructor(
    private ctx: DurableObjectState,
    private eventEmitter?: EventEmitter
  ) {}

  /**
   * Initialize the things table in SQLite
   */
  initTable(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS things (
        id TEXT PRIMARY KEY,
        type TEXT,
        data TEXT,
        created_at INTEGER,
        updated_at INTEGER,
        version INTEGER DEFAULT 1
      )
    `)

    this.ctx.storage.sql.exec(`
      CREATE INDEX IF NOT EXISTS idx_things_type ON things(type)
    `)
  }

  /**
   * Set the event emitter for thing change notifications
   */
  setEventEmitter(emitter: EventEmitter): void {
    this.eventEmitter = emitter
  }

  /**
   * Create a new thing
   * @param type The thing type (e.g., "Customer", "Order")
   * @param data The thing data
   * @returns The created thing with metadata
   */
  async create(type: string, data: Record<string, unknown>): Promise<ThingData> {
    // Validate input
    const inputForValidation = { $type: type, ...data }
    assertValidCreateThingInput(inputForValidation)

    const now = new Date().toISOString()
    const id = (data.$id as string) ?? generateThingId()

    const thing: ThingData = {
      $id: id,
      $type: type,
      $createdAt: now,
      $updatedAt: now,
      $version: 1,
      ...data,
    }

    // Store in memory
    this.things.set(id, thing)

    // Persist to SQLite
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO things (id, type, data, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, ?)`,
      id,
      type,
      JSON.stringify(thing),
      Date.now(),
      Date.now(),
      1
    )

    // Emit created event
    if (this.eventEmitter) {
      this.eventEmitter.send(`${type}.created`, thing)
    }

    return thing
  }

  /**
   * List things of a specific type with optional filtering
   * @param type The thing type to list
   * @param query Optional query options (where, limit, offset, select, exclude, orderBy, includeDeleted)
   * @returns Array of matching things
   */
  async list(type: string, query?: ThingQueryOptions): Promise<ThingData[]> {
    let sql = 'SELECT data FROM things WHERE type = ?'
    const params: unknown[] = [type]

    // Exclude soft-deleted items by default
    if (!query?.includeDeleted) {
      sql += " AND (json_extract(data, '$.$deletedAt') IS NULL)"
    }

    // Track if we have any in-memory-only operators that need post-filtering
    let remainingWhere: Record<string, unknown> | null = null

    // Build SQL WHERE clause from query operators (pushdown optimization)
    if (query?.where) {
      // Validate the where clause first - throws QueryValidationError if invalid
      const validatedWhere = validateWhereClause(query.where)

      // Build SQL WHERE clause for operators that can be pushed to SQLite
      const sqlWhere = buildSqlWhereClause(validatedWhere)

      if (sqlWhere.sql) {
        sql += ' AND ' + sqlWhere.sql
        params.push(...sqlWhere.params)
      }

      // Keep track of operators that need in-memory filtering ($regex, $exists)
      remainingWhere = sqlWhere.remainingWhere
    }

    // Apply ORDER BY for sorting
    if (query?.orderBy) {
      const orderClauses: string[] = []
      const orderByArray = Array.isArray(query.orderBy) ? query.orderBy : [query.orderBy]

      for (const orderSpec of orderByArray) {
        for (const [field, direction] of Object.entries(orderSpec)) {
          const dir = direction.toUpperCase() === 'DESC' ? 'DESC' : 'ASC'
          orderClauses.push(`json_extract(data, '$.${field}') ${dir}`)
        }
      }

      if (orderClauses.length > 0) {
        sql += ' ORDER BY ' + orderClauses.join(', ')
      }
    }

    // Apply LIMIT before OFFSET for proper pagination
    if (query?.limit) {
      sql += ' LIMIT ?'
      params.push(query.limit)
    }

    if (query?.offset) {
      sql += ' OFFSET ?'
      params.push(query.offset)
    }

    const rows = this.ctx.storage.sql.exec(sql, ...params).toArray()
    let results = rows.map((row) => JSON.parse(row.data as string) as ThingData)

    // Apply in-memory filtering for operators that couldn't be pushed to SQL ($regex, $exists)
    if (remainingWhere) {
      results = results.filter((thing) => matchesWhere(thing, remainingWhere!))
    }

    // Apply field selection or exclusion
    if (query?.select || query?.exclude) {
      results = results.map((thing) => this.applyFieldSelection(thing, query.select, query.exclude))
    }

    return results
  }

  /**
   * Apply field selection (select) or exclusion (exclude) to a thing
   */
  private applyFieldSelection(
    thing: ThingData,
    select?: string[],
    exclude?: string[]
  ): ThingData {
    // Always include system fields
    const systemFields = ['$id', '$type', '$createdAt', '$updatedAt', '$version', '$deletedAt']

    if (select) {
      // Only include selected fields + system fields
      const result: ThingData = {} as ThingData
      for (const key of Object.keys(thing)) {
        if (systemFields.includes(key) || select.includes(key)) {
          result[key as keyof ThingData] = thing[key as keyof ThingData]
        }
      }
      return result
    }

    if (exclude) {
      // Exclude specified fields (but never system fields)
      const result: ThingData = { ...thing }
      for (const key of exclude) {
        if (!systemFields.includes(key)) {
          delete (result as Record<string, unknown>)[key]
        }
      }
      return result
    }

    return thing
  }

  /**
   * Get a thing by ID
   * @param id The thing ID
   * @returns The thing or null if not found
   */
  get(id: string): ThingData | null {
    // Check memory first
    const fromMemory = this.things.get(id)
    if (fromMemory) return fromMemory

    // Check SQLite
    const rows = this.ctx.storage.sql.exec('SELECT data FROM things WHERE id = ?', id).toArray()
    if (rows.length > 0) {
      const thing = JSON.parse(rows[0].data as string) as ThingData
      this.things.set(id, thing)
      return thing
    }

    return null
  }

  /**
   * Get a thing by ID (async version for RPC compatibility)
   * @param id The thing ID
   * @returns Promise resolving to the thing or null
   */
  async getById(id: string): Promise<ThingData | null> {
    return this.get(id)
  }

  /**
   * Update a thing
   * @param type The thing type
   * @param id The thing ID
   * @param updates The updates to apply (can include $expectedVersion, $ifMatch, $inc)
   * @returns The updated thing
   * @throws Error if thing not found
   * @throws VersionConflictError if $expectedVersion doesn't match
   * @throws ConditionFailedError if $ifMatch conditions fail
   */
  async update(type: string, id: string, updates: Record<string, unknown>): Promise<ThingData> {
    const existing = this.get(id)
    if (!existing) {
      throw new Error(`Thing not found: ${id}`)
    }

    // Extract special update options
    const { $expectedVersion, $ifMatch, $inc, ...regularUpdates } = updates

    // Check optimistic concurrency control - version
    if ($expectedVersion !== undefined) {
      if (existing.$version !== $expectedVersion) {
        throw new VersionConflictError($expectedVersion as number, existing.$version ?? 0)
      }
    }

    // Check conditional update - $ifMatch
    if ($ifMatch !== undefined) {
      const conditions = $ifMatch as Record<string, unknown>
      for (const [field, expected] of Object.entries(conditions)) {
        const actual = existing[field as keyof ThingData]
        if (actual !== expected) {
          throw new ConditionFailedError(field, expected, actual)
        }
      }
    }

    // Apply atomic increments
    let finalUpdates = { ...regularUpdates }
    if ($inc !== undefined) {
      const increments = $inc as Record<string, number>
      for (const [field, delta] of Object.entries(increments)) {
        const currentValue = existing[field as keyof ThingData]
        if (typeof currentValue === 'number') {
          finalUpdates[field] = currentValue + delta
        } else {
          finalUpdates[field] = delta // If field doesn't exist or isn't a number, set to delta
        }
      }
    }

    const now = new Date().toISOString()
    const updated: ThingData = {
      ...existing,
      ...finalUpdates,
      $id: id,
      $type: type,
      $updatedAt: now,
      $version: (existing.$version ?? 0) + 1,
    }

    // Store in memory
    this.things.set(id, updated)

    // Persist to SQLite
    this.ctx.storage.sql.exec(
      `UPDATE things SET data = ?, updated_at = ?, version = ? WHERE id = ?`,
      JSON.stringify(updated),
      Date.now(),
      updated.$version,
      id
    )

    // Emit updated event
    if (this.eventEmitter) {
      this.eventEmitter.send(`${type}.updated`, updated)
    }

    return updated
  }

  /**
   * Update a thing by ID (looks up type automatically)
   * @param id The thing ID
   * @param updates The updates to apply
   * @returns The updated thing
   * @throws Error if thing not found
   */
  async updateById(id: string, updates: Record<string, unknown>): Promise<ThingData> {
    const existing = this.get(id)
    if (!existing) {
      throw new Error(`Thing not found: ${id}`)
    }
    return this.update(existing.$type, id, updates)
  }

  /**
   * Delete a thing
   * @param type The thing type
   * @param id The thing ID
   * @returns true if deleted, false if not found
   */
  async delete(type: string, id: string): Promise<boolean> {
    const existing = this.get(id)
    if (!existing) {
      return false
    }

    // Remove from memory
    this.things.delete(id)

    // Remove from SQLite
    this.ctx.storage.sql.exec('DELETE FROM things WHERE id = ?', id)

    // Emit deleted event
    if (this.eventEmitter) {
      this.eventEmitter.send(`${type}.deleted`, { $id: id })
    }

    return true
  }

  /**
   * Delete a thing by ID (looks up type automatically)
   * @param id The thing ID
   * @returns true if deleted, false if not found
   */
  async deleteById(id: string): Promise<boolean> {
    const existing = this.get(id)
    if (!existing) {
      return false
    }
    return this.delete(existing.$type, id)
  }

  /**
   * Clear the in-memory cache (for eviction simulation)
   * Note: Does not clear SQLite - things persist
   */
  clearCache(): void {
    this.things.clear()
  }

  /**
   * Get count of things in SQLite
   */
  getCount(): number {
    const result = this.ctx.storage.sql
      .exec('SELECT COUNT(*) as count FROM things')
      .toArray()
    return (result[0]?.count as number) ?? 0
  }

  // =========================================================================
  // BATCH OPERATIONS
  // =========================================================================

  /**
   * Create multiple things at once
   * @param type The thing type
   * @param items Array of data objects to create
   * @returns Array of created things
   */
  async createMany(type: string, items: Array<Record<string, unknown>>): Promise<ThingData[]> {
    const results: ThingData[] = []

    for (const data of items) {
      const thing = await this.create(type, data)
      results.push(thing)
    }

    return results
  }

  /**
   * Update multiple things matching a filter
   * @param type The thing type
   * @param filter Query filter with where clause
   * @param updates Updates to apply to all matching things
   * @returns Number of updated things
   */
  async updateMany(
    type: string,
    filter: { where?: Record<string, unknown> },
    updates: Record<string, unknown>
  ): Promise<number> {
    // Get all matching things
    const things = await this.list(type, { where: filter.where })

    let count = 0
    for (const thing of things) {
      await this.update(type, thing.$id, updates)
      count++
    }

    return count
  }

  /**
   * Delete multiple things matching a filter
   * @param type The thing type
   * @param filter Query filter with where clause
   * @returns Number of deleted things
   */
  async deleteMany(type: string, filter: { where?: Record<string, unknown> }): Promise<number> {
    // Get all matching things
    const things = await this.list(type, { where: filter.where })

    let count = 0
    for (const thing of things) {
      const deleted = await this.delete(type, thing.$id)
      if (deleted) count++
    }

    return count
  }

  // =========================================================================
  // UPSERT OPERATION
  // =========================================================================

  /**
   * Create or update a thing (upsert)
   * If a thing with the given $id exists, update it. Otherwise, create it.
   * @param type The thing type
   * @param data The data (must include $id for upsert behavior)
   * @returns The created or updated thing
   */
  async upsert(type: string, data: Record<string, unknown>): Promise<ThingData> {
    const id = data.$id as string
    if (!id) {
      // No ID provided, just create
      return this.create(type, data)
    }

    const existing = this.get(id)
    if (existing) {
      // Update existing
      return this.update(type, id, data)
    } else {
      // Create new
      return this.create(type, data)
    }
  }

  // =========================================================================
  // COUNT AND AGGREGATION
  // =========================================================================

  /**
   * Count things of a specific type with optional filtering
   * @param type The thing type
   * @param query Optional query with where clause
   * @returns Count of matching things
   */
  async count(type: string, query?: { where?: Record<string, unknown> }): Promise<number> {
    let sql = "SELECT COUNT(*) as count FROM things WHERE type = ? AND (json_extract(data, '$.$deletedAt') IS NULL)"
    const params: unknown[] = [type]

    // Build SQL WHERE clause from query operators (pushdown optimization)
    if (query?.where) {
      // Validate the where clause first - throws QueryValidationError if invalid
      const validatedWhere = validateWhereClause(query.where)

      // Build SQL WHERE clause for operators that can be pushed to SQLite
      const sqlWhere = buildSqlWhereClause(validatedWhere)

      if (sqlWhere.sql) {
        sql += ' AND ' + sqlWhere.sql
        params.push(...sqlWhere.params)
      }

      // If there are remaining where clauses that can't be pushed to SQL,
      // we need to do in-memory filtering - fall back to list and count
      if (sqlWhere.remainingWhere && Object.keys(sqlWhere.remainingWhere).length > 0) {
        const things = await this.list(type, query)
        return things.length
      }
    }

    const result = this.ctx.storage.sql.exec(sql, ...params).toArray()
    return (result[0]?.count as number) ?? 0
  }

  /**
   * Find the first thing matching the query
   * @param type The thing type
   * @param query Query options (where, orderBy)
   * @returns The first matching thing or null
   */
  async findFirst(type: string, query?: ThingQueryOptions): Promise<ThingData | null> {
    const results = await this.list(type, { ...query, limit: 1 })
    return results.length > 0 ? results[0] : null
  }

  // =========================================================================
  // SOFT DELETE
  // =========================================================================

  /**
   * Soft delete a thing (set $deletedAt timestamp)
   * @param type The thing type
   * @param id The thing ID
   * @returns The soft-deleted thing
   */
  async softDelete(type: string, id: string): Promise<ThingData> {
    const existing = this.get(id)
    if (!existing) {
      throw new Error(`Thing not found: ${id}`)
    }

    const now = new Date().toISOString()
    return this.update(type, id, { $deletedAt: now })
  }

  /**
   * Soft delete a thing by ID (looks up type automatically)
   * @param id The thing ID
   * @returns The soft-deleted thing
   */
  async softDeleteById(id: string): Promise<ThingData> {
    const existing = this.get(id)
    if (!existing) {
      throw new Error(`Thing not found: ${id}`)
    }
    return this.softDelete(existing.$type, id)
  }

  /**
   * Restore a soft-deleted thing (clear $deletedAt timestamp)
   * @param type The thing type
   * @param id The thing ID
   * @returns The restored thing
   */
  async restore(type: string, id: string): Promise<ThingData> {
    // Need to get the thing even if it's deleted
    const rows = this.ctx.storage.sql.exec('SELECT data FROM things WHERE id = ?', id).toArray()
    if (rows.length === 0) {
      throw new Error(`Thing not found: ${id}`)
    }

    const existing = JSON.parse(rows[0].data as string) as ThingData
    const now = new Date().toISOString()

    const updated: ThingData = {
      ...existing,
      $deletedAt: undefined, // Clear deletion timestamp
      $updatedAt: now,
      $version: (existing.$version ?? 0) + 1,
    }

    // Store in memory
    this.things.set(id, updated)

    // Persist to SQLite
    this.ctx.storage.sql.exec(
      `UPDATE things SET data = ?, updated_at = ?, version = ? WHERE id = ?`,
      JSON.stringify(updated),
      Date.now(),
      updated.$version,
      id
    )

    // Emit restored event
    if (this.eventEmitter) {
      this.eventEmitter.send(`${type}.restored`, updated)
    }

    return updated
  }

  /**
   * Restore a soft-deleted thing by ID (looks up type automatically)
   * @param id The thing ID
   * @returns The restored thing
   */
  async restoreById(id: string): Promise<ThingData> {
    // Need to get the thing even if it's deleted
    const rows = this.ctx.storage.sql.exec('SELECT data FROM things WHERE id = ?', id).toArray()
    if (rows.length === 0) {
      throw new Error(`Thing not found: ${id}`)
    }

    const existing = JSON.parse(rows[0].data as string) as ThingData
    return this.restore(existing.$type, id)
  }
}
