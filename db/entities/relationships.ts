// Relationships storage - subject-predicate-object triples
// Generic types added per do-jqrj
// Storage abstraction added per do-68rr
// Branded types added per do-e3my
// Types moved to types.ts per do-stc2d.1 to break circular dependencies

import type { StorableData } from '../utils/types'
import type { StorageAdapter } from '../storage/storage'
import { applyCursorPagination } from '../query/pagination.js'

// Re-export types from types.ts for backward compatibility
export type {
  BaseRelationship,
  Relationship,
  RelationshipInput,
  RelationshipQuery,
} from '../utils/types'

// Import types for local use
import type {
  BaseRelationship,
  Relationship,
  RelationshipInput,
  RelationshipQuery,
} from '../utils/types'

/**
 * Cursor-based pagination result for relationships
 */
export interface RelationshipCursorResult<M extends StorableData = StorableData> {
  items: Relationship<M>[]
  cursor?: string
  hasMore: boolean
}

/**
 * Options for cursor-based relationship queries
 */
export interface RelationshipCursorOptions extends RelationshipQuery {
  cursor?: string
  limit?: number
  direction?: 'forward' | 'backward'
}

/**
 * RelationshipsStore interface with generic type parameter
 * M defaults to StorableData for backward compatibility
 */
export interface RelationshipsStore<M extends StorableData = StorableData> {
  add(rel: RelationshipInput<M>): Promise<Relationship<M>>
  remove(rel: Pick<BaseRelationship, 'subject' | 'predicate' | 'object'>): Promise<void>
  find(query: RelationshipQuery): Promise<Relationship<M>[]>
  findWithCursor?(options: RelationshipCursorOptions): Promise<RelationshipCursorResult<M>>

  // Convenience methods
  getRelated(subjectId: string, predicate: string): Promise<string[]>
  getRelatedTo(objectId: string, predicate: string): Promise<string[]>
}

/**
 * Key prefix for relationships in storage adapter
 */
const RELATIONSHIPS_PREFIX = 'rel:'

/**
 * Generate a deterministic key for a relationship
 */
function relationshipKey(rel: Pick<BaseRelationship, 'subject' | 'predicate' | 'object'>): string {
  // Use a deterministic key based on the triple
  return `${RELATIONSHIPS_PREFIX}${rel.subject}:${rel.predicate}:${rel.object}`
}

/**
 * Creates a RelationshipsStore backed by a StorageAdapter.
 *
 * This factory function creates a relationship store that persists relationships
 * using the provided storage adapter. Relationships are subject-predicate-object
 * triples (e.g., "User owns Order", "Order belongsTo Customer").
 *
 * @typeParam M - The metadata type for relationships, defaults to StorableData
 * @param adapter - The storage adapter to use for persistence
 * @returns A RelationshipsStore instance for managing entity relationships
 *
 * @example
 * ```typescript
 * import { createRelationshipsStoreWithAdapter, SQLiteAdapter } from '@dotdo/db'
 *
 * // Create store with SQLite backend
 * const adapter = new SQLiteAdapter(storage)
 * const relationships = createRelationshipsStoreWithAdapter(adapter)
 *
 * // Add a relationship
 * await relationships.add({
 *   subject: 'user-123',
 *   predicate: 'owns',
 *   object: 'order-456'
 * })
 *
 * // Find relationships
 * const userOrders = await relationships.find({ subject: 'user-123', predicate: 'owns' })
 *
 * // Get related object IDs
 * const ownedOrderIds = await relationships.getRelated('user-123', 'owns')
 * // ['order-456', 'order-789', ...]
 *
 * // Get subjects related to an object
 * const orderOwners = await relationships.getRelatedTo('order-456', 'owns')
 * // ['user-123']
 * ```
 *
 * @stable
 * @since 1.0.0
 */
export function createRelationshipsStoreWithAdapter<M extends StorableData = StorableData>(
  adapter: StorageAdapter
): RelationshipsStore<M> {
  return {
    async add(rel) {
      const key = relationshipKey(rel)

      // Check for duplicate
      const existing = await adapter.has(key)
      if (existing) {
        throw new Error('Relationship already exists')
      }

      const relationship = {
        ...rel,
        $createdAt: Date.now()
      } as Relationship<M>

      await adapter.put(key, relationship)
      return relationship
    },

    async remove(rel) {
      const key = relationshipKey(rel)

      const exists = await adapter.has(key)
      if (!exists) {
        throw new Error('Relationship not found')
      }

      await adapter.delete(key)
    },

    async find(query) {
      // Exact triple: O(1) point lookup
      if (query.subject && query.predicate && query.object) {
        const rel = await adapter.get<Relationship<M>>(relationshipKey({
          subject: query.subject,
          predicate: query.predicate,
          object: query.object,
        }))
        return rel ? [rel] : []
      }

      // Narrow prefix scan using subject[:predicate:] key layout
      const prefix = query.subject
        ? query.predicate
          ? `${RELATIONSHIPS_PREFIX}${query.subject}:${query.predicate}:`
          : `${RELATIONSHIPS_PREFIX}${query.subject}:`
        : RELATIONSHIPS_PREFIX

      const result = await adapter.list<Relationship<M>>({ prefix, includeValues: true })
      const matches: Relationship<M>[] = []
      for (const r of result.entries.values()) {
        if (!r) continue
        if (query.subject && r.subject !== query.subject) continue
        if (query.predicate && r.predicate !== query.predicate) continue
        if (query.object && r.object !== query.object) continue
        matches.push(r)
      }
      return matches
    },

    async getRelated(subjectId, predicate) {
      const rels = await this.find({ subject: subjectId, predicate })
      return rels.map(r => r.object)
    },

    async getRelatedTo(objectId, predicate) {
      const rels = await this.find({ object: objectId, predicate })
      return rels.map(r => r.subject)
    }
  }
}

/**
 * Creates an in-memory RelationshipsStore for testing and development.
 *
 * This factory function creates a relationship store backed by in-memory storage.
 * Relationships will be lost when the process ends. Use
 * `createRelationshipsStoreWithAdapter()` with a persistent adapter for production.
 *
 * @typeParam M - The metadata type for relationships, defaults to StorableData
 * @returns A RelationshipsStore instance for managing entity relationships
 *
 * @example
 * ```typescript
 * import { createRelationshipsStore } from '@dotdo/db'
 *
 * const relationships = createRelationshipsStore()
 *
 * // With typed metadata
 * interface RelationshipMeta { createdBy: string; note?: string }
 * const typedRels = createRelationshipsStore<RelationshipMeta>()
 *
 * await typedRels.add({
 *   subject: 'user-123',
 *   predicate: 'follows',
 *   object: 'user-456',
 *   createdBy: 'system',
 *   note: 'Auto-follow on signup'
 * })
 * ```
 *
 * @stable
 * @since 1.0.0
 */
export function createRelationshipsStore<M extends StorableData = StorableData>(): RelationshipsStore<M> {
  const byKey = new Map<string, Relationship<M>>()
  const bySubject = new Map<string, Set<Relationship<M>>>()
  const byObject = new Map<string, Set<Relationship<M>>>()
  const byPredicate = new Map<string, Set<Relationship<M>>>()

  const addToIndex = (index: Map<string, Set<Relationship<M>>>, key: string, rel: Relationship<M>) => {
    let set = index.get(key)
    if (!set) {
      set = new Set()
      index.set(key, set)
    }
    set.add(rel)
  }

  const removeFromIndex = (index: Map<string, Set<Relationship<M>>>, key: string, rel: Relationship<M>) => {
    const set = index.get(key)
    if (!set) return
    set.delete(rel)
    if (set.size === 0) {
      index.delete(key)
    }
  }

  const queryRelationships = (query: RelationshipQuery): Relationship<M>[] => {
    if (query.subject && query.predicate && query.object) {
      const found = byKey.get(relationshipKey({
        subject: query.subject,
        predicate: query.predicate,
        object: query.object,
      }))
      return found ? [found] : []
    }

    // Pick the smallest candidate index set to minimize scanning
    let candidates: Iterable<Relationship<M>>
    const subjSet = query.subject ? bySubject.get(query.subject) : undefined
    const objSet = query.object ? byObject.get(query.object) : undefined
    const predSet = query.predicate ? byPredicate.get(query.predicate) : undefined

    if ((query.subject && !subjSet) || (query.object && !objSet) || (query.predicate && !predSet)) {
      return []
    }

    if (subjSet && objSet) {
      candidates = subjSet.size <= objSet.size ? subjSet : objSet
    } else if (subjSet) {
      candidates = subjSet
    } else if (objSet) {
      candidates = objSet
    } else if (predSet) {
      candidates = predSet
    } else {
      candidates = byKey.values()
    }

    if (predSet && candidates !== predSet && predSet.size < (candidates as Set<Relationship<M>>).size) {
      candidates = predSet
    }

    const results: Relationship<M>[] = []
    for (const r of candidates) {
      if (query.subject && r.subject !== query.subject) continue
      if (query.predicate && r.predicate !== query.predicate) continue
      if (query.object && r.object !== query.object) continue
      results.push(r)
    }
    return results
  }

  return {
    async add(rel) {
      const key = relationshipKey(rel)
      if (byKey.has(key)) {
        throw new Error('Relationship already exists')
      }

      const relationship = {
        ...rel,
        $createdAt: Date.now()
      } as Relationship<M>

      byKey.set(key, relationship)
      addToIndex(bySubject, relationship.subject, relationship)
      addToIndex(byObject, relationship.object, relationship)
      addToIndex(byPredicate, relationship.predicate, relationship)
      return relationship
    },

    async remove(rel) {
      const key = relationshipKey(rel)
      const existing = byKey.get(key)
      if (!existing) {
        throw new Error('Relationship not found')
      }
      byKey.delete(key)
      removeFromIndex(bySubject, existing.subject, existing)
      removeFromIndex(byObject, existing.object, existing)
      removeFromIndex(byPredicate, existing.predicate, existing)
    },

    async find(query) {
      return queryRelationships(query)
    },

    async findWithCursor(options = {}) {
      const results = queryRelationships(options)

      // Generate a unique ID for relationships based on the triple
      const getRelId = (r: Relationship<M>) => `${r.subject}:${r.predicate}:${r.object}`

      // Sort by createdAt descending, then by ID descending for stable ordering
      results.sort((a, b) => {
        const timeDiff = b.$createdAt - a.$createdAt
        if (timeDiff !== 0) return timeDiff
        // Secondary sort by ID descending for stable cursor pagination
        return getRelId(b).localeCompare(getRelId(a))
      })

      return applyCursorPagination(
        results,
        options,
        '$createdAt',
        'desc',
        getRelId,
        (item) => item.$createdAt
      )
    },

    async getRelated(subjectId, predicate) {
      const set = bySubject.get(subjectId)
      if (!set) return []
      const objects: string[] = []
      for (const r of set) {
        if (r.predicate === predicate) objects.push(r.object)
      }
      return objects
    },

    async getRelatedTo(objectId, predicate) {
      const set = byObject.get(objectId)
      if (!set) return []
      const subjects: string[] = []
      for (const r of set) {
        if (r.predicate === predicate) subjects.push(r.subject)
      }
      return subjects
    }
  }
}
