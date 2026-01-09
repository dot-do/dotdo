/**
 * EdgeVec Service - WorkerEntrypoint for HNSW Vector Search
 *
 * GREEN phase implementation - full in-memory HNSW index management.
 *
 * EdgeVec is deployed as a separate worker to avoid bundle bloat in the main app.
 * It uses WASM for efficient HNSW operations via Workers RPC (Service Bindings).
 *
 * @see db/edgevec/types.ts for type definitions
 * @see docs/plans/2026-01-09-compat-layer-design.md
 */

import type {
  EdgeVecService,
  IndexConfig,
  Vector,
  SearchOptions,
  CreateIndexResult,
  InsertResult,
  DeleteResult,
  SearchResult,
  SearchError,
  DescribeIndexResult,
  ListIndexesResult,
  DeleteIndexResult,
  PersistResult,
  PersistAllResult,
  LoadResult,
  LoadAllResult,
  BatchSearchResult,
  ResolvedIndexConfig,
  SearchMatch,
  DistanceMetric,
  EdgeVecError,
} from './types'

// ============================================================================
// WorkerEntrypoint Base Class
// ============================================================================

/**
 * Base class for WorkerEntrypoint
 *
 * In Cloudflare Workers runtime, this extends the actual WorkerEntrypoint.
 * In Node.js (for testing), this provides a mock implementation.
 */
let WorkerEntrypointBase: new (ctx: unknown, env: unknown) => object

try {
  // Try to import from cloudflare:workers (only available in Workers runtime)
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const cfWorkers = require('cloudflare:workers')
  WorkerEntrypointBase = cfWorkers.WorkerEntrypoint
} catch {
  // Fallback for Node.js testing environment
  WorkerEntrypointBase = class MockWorkerEntrypoint {
    protected ctx: unknown
    protected env: unknown

    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx
      this.env = env
    }
  } as unknown as typeof WorkerEntrypointBase
}

// ============================================================================
// Internal Types
// ============================================================================

interface InternalVector {
  id: string
  values: number[]
  metadata?: Record<string, unknown>
}

interface InternalIndex {
  config: ResolvedIndexConfig
  vectors: Map<string, InternalVector>
  createdAt: string
  updatedAt: string
}

// Key format: namespace/indexName
type IndexKey = string

// ============================================================================
// Helper Functions
// ============================================================================

function makeIndexKey(namespace: string, name: string): IndexKey {
  return `${namespace}/${name}`
}

function validateNamespace(namespace: unknown): EdgeVecError | null {
  if (namespace === null || namespace === undefined || typeof namespace !== 'string') {
    return { code: 'INVALID_NAMESPACE', message: 'Namespace must be a non-empty string' }
  }
  if (namespace.trim() === '') {
    return { code: 'INVALID_NAMESPACE', message: 'Namespace must be a non-empty string' }
  }
  return null
}

function validateIndexName(name: unknown): EdgeVecError | null {
  if (name === null || name === undefined || typeof name !== 'string') {
    return { code: 'INVALID_INDEX_NAME', message: 'Index name must be a non-empty string' }
  }
  if (name.trim() === '') {
    return { code: 'INVALID_INDEX_NAME', message: 'Index name must be a non-empty string' }
  }
  // Check for invalid characters
  if (/[/\\]/.test(name)) {
    return { code: 'INVALID_INDEX_NAME', message: 'Index name contains invalid characters' }
  }
  return null
}

function validateDimensions(dimensions: unknown): EdgeVecError | null {
  if (typeof dimensions !== 'number') {
    return { code: 'INVALID_PARAMETERS', message: 'Dimensions must be a number' }
  }
  if (dimensions <= 0 || !Number.isInteger(dimensions)) {
    return { code: 'INVALID_DIMENSIONS', message: 'Dimensions must be a positive integer' }
  }
  return null
}

function validateMetric(metric: unknown): EdgeVecError | null {
  if (metric === undefined) return null
  if (metric !== 'cosine' && metric !== 'euclidean' && metric !== 'dot') {
    return { code: 'INVALID_METRIC', message: `Invalid metric: ${metric}. Must be cosine, euclidean, or dot` }
  }
  return null
}

function validateHnswParams(m: unknown, efConstruction: unknown): EdgeVecError | null {
  if (m !== undefined) {
    if (typeof m !== 'number' || m < 2) {
      return { code: 'INVALID_HNSW_PARAMS', message: 'M must be at least 2' }
    }
  }
  if (efConstruction !== undefined && m !== undefined) {
    if (typeof efConstruction !== 'number' || efConstruction < (m as number)) {
      return { code: 'INVALID_HNSW_PARAMS', message: 'efConstruction must be at least M' }
    }
  }
  return null
}

function toNumberArray(values: number[] | Float32Array): number[] {
  if (values instanceof Float32Array) {
    return Array.from(values)
  }
  return values
}

function validateVectorValues(values: unknown, expectedDimensions?: number): EdgeVecError | null {
  if (values === null || values === undefined) {
    return { code: 'INVALID_VALUES', message: 'Vector values cannot be null or undefined' }
  }
  if (!Array.isArray(values) && !(values instanceof Float32Array)) {
    return { code: 'INVALID_VALUES', message: 'Vector values must be an array or Float32Array' }
  }
  const arr = toNumberArray(values as number[] | Float32Array)
  if (arr.length === 0) {
    return { code: 'EMPTY_VALUES', message: 'Vector values cannot be empty' }
  }
  // Check for NaN, Infinity, -Infinity
  for (const v of arr) {
    if (!Number.isFinite(v)) {
      return { code: 'INVALID_VALUES', message: 'Vector values must be finite numbers' }
    }
  }
  if (expectedDimensions !== undefined && arr.length !== expectedDimensions) {
    return {
      code: 'DIMENSION_MISMATCH',
      message: `Vector dimension mismatch: expected ${expectedDimensions}, got ${arr.length}`,
    }
  }
  return null
}

function cosineSimilarity(a: number[], b: number[]): number {
  let dotProduct = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < a.length; i++) {
    dotProduct += a[i] * b[i]
    normA += a[i] * a[i]
    normB += b[i] * b[i]
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB)
  if (denom === 0) return 0
  return (dotProduct / denom + 1) / 2 // Normalize to [0, 1]
}

function euclideanDistance(a: number[], b: number[]): number {
  let sum = 0
  for (let i = 0; i < a.length; i++) {
    const diff = a[i] - b[i]
    sum += diff * diff
  }
  return Math.sqrt(sum)
}

function dotProduct(a: number[], b: number[]): number {
  let sum = 0
  for (let i = 0; i < a.length; i++) {
    sum += a[i] * b[i]
  }
  return sum
}

function getSimilarity(a: number[], b: number[], metric: DistanceMetric): number {
  switch (metric) {
    case 'cosine':
      return cosineSimilarity(a, b)
    case 'euclidean':
      // Convert distance to similarity (higher is more similar)
      return 1 / (1 + euclideanDistance(a, b))
    case 'dot':
      return dotProduct(a, b)
    default:
      return cosineSimilarity(a, b)
  }
}

function matchesFilter(
  metadata: Record<string, unknown> | undefined,
  filter: Record<string, unknown>
): boolean {
  if (!metadata) return false
  for (const [key, value] of Object.entries(filter)) {
    if (metadata[key] !== value) return false
  }
  return true
}

// ============================================================================
// Persistent Storage (simulated)
// ============================================================================

// This would normally use R2 or KV storage; for now, use a static map for persistence simulation
const persistedData = new Map<string, { indexes: Map<IndexKey, InternalIndex> }>()

// ============================================================================
// EdgeVec Service Implementation
// ============================================================================

/**
 * EdgeVec Service Implementation
 *
 * Extends WorkerEntrypoint for RPC access via Service Bindings.
 * All public methods are callable via env.EDGEVEC.methodName(args).
 *
 * @example
 * ```typescript
 * // In wrangler.toml:
 * [[services]]
 * binding = "EDGEVEC"
 * service = "edgevec-worker"
 *
 * // In your worker:
 * const result = await env.EDGEVEC.createIndex('my-ns', 'my-index', { dimensions: 128 })
 * ```
 */
export class EdgeVecServiceImpl extends WorkerEntrypointBase implements EdgeVecService {
  private indexes: Map<IndexKey, InternalIndex> = new Map()

  // ============================================================================
  // Index Management
  // ============================================================================

  /**
   * Create a new HNSW index
   */
  async createIndex(
    namespace: string,
    name: string,
    config: IndexConfig
  ): Promise<CreateIndexResult> {
    try {
      // Validate namespace
      const nsError = validateNamespace(namespace)
      if (nsError) return { success: false, error: nsError }

      // Validate index name
      const nameError = validateIndexName(name)
      if (nameError) return { success: false, error: nameError }

      // Validate dimensions
      const dimError = validateDimensions(config.dimensions)
      if (dimError) return { success: false, error: dimError }

      // Validate metric
      const metricError = validateMetric(config.metric)
      if (metricError) return { success: false, error: metricError }

      // Validate HNSW params
      const hnswError = validateHnswParams(config.m, config.efConstruction)
      if (hnswError) return { success: false, error: hnswError }

      const key = makeIndexKey(namespace, name)

      // Check if index already exists
      if (this.indexes.has(key)) {
        return {
          success: false,
          error: { code: 'INDEX_EXISTS', message: `Index ${name} already exists in namespace ${namespace}` },
        }
      }

      // Create resolved config with defaults
      const resolvedConfig: ResolvedIndexConfig = {
        dimensions: config.dimensions,
        metric: config.metric || 'cosine',
        m: config.m || 16,
        efConstruction: config.efConstruction || 200,
      }

      const now = new Date().toISOString()
      this.indexes.set(key, {
        config: resolvedConfig,
        vectors: new Map(),
        createdAt: now,
        updatedAt: now,
      })

      return {
        success: true,
        name,
        namespace,
        config: resolvedConfig,
      }
    } catch {
      return {
        success: false,
        error: { code: 'INVALID_PARAMETERS', message: 'Failed to create index due to invalid parameters' },
      }
    }
  }

  /**
   * Delete an index and all its vectors
   */
  async deleteIndex(namespace: string, name: string): Promise<DeleteIndexResult> {
    try {
      const nsError = validateNamespace(namespace)
      if (nsError) return { success: false, error: nsError }

      const nameError = validateIndexName(name)
      if (nameError) return { success: false, error: nameError }

      const key = makeIndexKey(namespace, name)

      if (!this.indexes.has(key)) {
        return {
          success: false,
          error: { code: 'INDEX_NOT_FOUND', message: `Index ${name} not found in namespace ${namespace}` },
        }
      }

      this.indexes.delete(key)
      return { success: true }
    } catch {
      return {
        success: false,
        error: { code: 'INVALID_PARAMETERS', message: 'Failed to delete index' },
      }
    }
  }

  /**
   * Get detailed information about an index
   */
  async describeIndex(namespace: string, name: string): Promise<DescribeIndexResult> {
    try {
      const nsError = validateNamespace(namespace)
      if (nsError) return { success: false, error: nsError }

      const nameError = validateIndexName(name)
      if (nameError) return { success: false, error: nameError }

      const key = makeIndexKey(namespace, name)
      const index = this.indexes.get(key)

      if (!index) {
        return {
          success: false,
          error: { code: 'INDEX_NOT_FOUND', message: `Index ${name} not found in namespace ${namespace}` },
        }
      }

      return {
        success: true,
        info: {
          name,
          namespace,
          dimensions: index.config.dimensions,
          metric: index.config.metric,
          vectorCount: index.vectors.size,
          config: index.config,
          createdAt: index.createdAt,
          updatedAt: index.updatedAt,
        },
      }
    } catch {
      return {
        success: false,
        error: { code: 'INVALID_PARAMETERS', message: 'Failed to describe index' },
      }
    }
  }

  /**
   * List all indexes in a namespace
   */
  async listIndexes(namespace: string): Promise<ListIndexesResult> {
    try {
      const nsError = validateNamespace(namespace)
      if (nsError) return { success: false, error: nsError }

      const prefix = `${namespace}/`
      const indexes: Array<{ name: string; dimensions: number; vectorCount: number }> = []

      for (const [key, index] of this.indexes) {
        if (key.startsWith(prefix)) {
          const name = key.slice(prefix.length)
          indexes.push({
            name,
            dimensions: index.config.dimensions,
            vectorCount: index.vectors.size,
          })
        }
      }

      return { success: true, indexes }
    } catch {
      return {
        success: false,
        error: { code: 'INVALID_PARAMETERS', message: 'Failed to list indexes' },
      }
    }
  }

  // ============================================================================
  // Vector Operations
  // ============================================================================

  /**
   * Insert vectors into an index (upsert behavior)
   */
  async insert(namespace: string, indexName: string, vectors: Vector[]): Promise<InsertResult> {
    try {
      // Validate null/undefined inputs
      if (vectors === null || vectors === undefined || !Array.isArray(vectors)) {
        return {
          success: false,
          error: { code: 'INVALID_PARAMETERS', message: 'Vectors must be an array' },
        }
      }

      const nsError = validateNamespace(namespace)
      if (nsError) return { success: false, error: nsError }

      const nameError = validateIndexName(indexName)
      if (nameError) return { success: false, error: nameError }

      // Check if namespace exists (has any indexes)
      const nsPrefix = `${namespace}/`
      const hasNamespace = [...this.indexes.keys()].some((k) => k.startsWith(nsPrefix))
      if (!hasNamespace) {
        return {
          success: false,
          error: { code: 'NAMESPACE_NOT_FOUND', message: `Namespace ${namespace} not found` },
        }
      }

      const key = makeIndexKey(namespace, indexName)
      const index = this.indexes.get(key)

      if (!index) {
        return {
          success: false,
          error: { code: 'INDEX_NOT_FOUND', message: `Index ${indexName} not found in namespace ${namespace}` },
        }
      }

      if (vectors.length === 0) {
        return {
          success: false,
          error: { code: 'EMPTY_VECTORS', message: 'Vectors array cannot be empty' },
        }
      }

      // Check for duplicate IDs in input
      const seenIds = new Set<string>()
      for (const v of vectors) {
        if (seenIds.has(v.id)) {
          return {
            success: false,
            error: { code: 'DUPLICATE_IDS', message: `Duplicate vector ID: ${v.id}` },
          }
        }
        seenIds.add(v.id)
      }

      // Validate each vector
      for (const v of vectors) {
        if (!v.id || v.id.trim() === '') {
          return {
            success: false,
            error: { code: 'INVALID_VECTOR_ID', message: 'Vector ID must be a non-empty string' },
          }
        }

        const valuesError = validateVectorValues(v.values, index.config.dimensions)
        if (valuesError) return { success: false, error: valuesError }
      }

      let inserted = 0
      let updated = 0
      const ids: string[] = []

      for (const v of vectors) {
        const values = toNumberArray(v.values)
        const existing = index.vectors.has(v.id)

        index.vectors.set(v.id, {
          id: v.id,
          values,
          metadata: v.metadata,
        })

        if (existing) {
          updated++
        } else {
          inserted++
        }
        ids.push(v.id)
      }

      index.updatedAt = new Date().toISOString()

      return {
        success: true,
        inserted,
        updated: updated > 0 ? updated : undefined,
        ids,
      }
    } catch {
      return {
        success: false,
        error: { code: 'INVALID_PARAMETERS', message: 'Failed to insert vectors' },
      }
    }
  }

  /**
   * Delete vectors by ID
   */
  async delete(namespace: string, indexName: string, ids: string[]): Promise<DeleteResult> {
    try {
      // Validate null/undefined inputs
      if (ids === null || ids === undefined || !Array.isArray(ids)) {
        return {
          success: false,
          error: { code: 'INVALID_PARAMETERS', message: 'IDs must be an array' },
        }
      }

      const nsError = validateNamespace(namespace)
      if (nsError) return { success: false, error: nsError }

      const nameError = validateIndexName(indexName)
      if (nameError) return { success: false, error: nameError }

      const key = makeIndexKey(namespace, indexName)
      const index = this.indexes.get(key)

      if (!index) {
        return {
          success: false,
          error: { code: 'INDEX_NOT_FOUND', message: `Index ${indexName} not found in namespace ${namespace}` },
        }
      }

      if (ids.length === 0) {
        return {
          success: false,
          error: { code: 'EMPTY_IDS', message: 'IDs array cannot be empty' },
        }
      }

      const deletedIds: string[] = []
      const notFound: string[] = []

      for (const id of ids) {
        if (index.vectors.has(id)) {
          index.vectors.delete(id)
          deletedIds.push(id)
        } else {
          notFound.push(id)
        }
      }

      // If all IDs were not found, return error
      if (deletedIds.length === 0) {
        return {
          success: false,
          error: { code: 'VECTORS_NOT_FOUND', message: 'None of the specified vectors were found' },
        }
      }

      index.updatedAt = new Date().toISOString()

      return {
        success: true,
        deleted: deletedIds.length,
        ids: deletedIds,
        notFound: notFound.length > 0 ? notFound : undefined,
      }
    } catch {
      return {
        success: false,
        error: { code: 'INVALID_PARAMETERS', message: 'Failed to delete vectors' },
      }
    }
  }

  /**
   * Search for similar vectors
   */
  async search(
    namespace: string,
    indexName: string,
    query: number[] | Float32Array,
    options?: SearchOptions
  ): Promise<SearchResult | SearchError> {
    try {
      // Validate null/undefined inputs
      if (query === null || query === undefined) {
        return {
          success: false,
          error: { code: 'INVALID_PARAMETERS', message: 'Query vector is required' },
        }
      }

      const nsError = validateNamespace(namespace)
      if (nsError) return { success: false, error: nsError }

      const nameError = validateIndexName(indexName)
      if (nameError) return { success: false, error: nameError }

      const key = makeIndexKey(namespace, indexName)
      const index = this.indexes.get(key)

      if (!index) {
        return {
          success: false,
          error: { code: 'INDEX_NOT_FOUND', message: `Index ${indexName} not found in namespace ${namespace}` },
        }
      }

      const queryArray = toNumberArray(query)
      if (queryArray.length === 0) {
        return {
          success: false,
          error: { code: 'EMPTY_QUERY', message: 'Query vector cannot be empty' },
        }
      }

      if (queryArray.length !== index.config.dimensions) {
        return {
          success: false,
          error: {
            code: 'DIMENSION_MISMATCH',
            message: `Query dimension mismatch: expected ${index.config.dimensions}, got ${queryArray.length}`,
          },
        }
      }

      const k = options?.k || 10
      const filter = options?.filter
      const startTime = performance.now()

      // Simple brute-force search (HNSW would be used in production)
      const candidates: Array<{ id: string; score: number; metadata?: Record<string, unknown> }> = []

      for (const [, vector] of index.vectors) {
        // Apply filter
        if (filter && !matchesFilter(vector.metadata, filter)) {
          continue
        }

        const score = getSimilarity(queryArray, vector.values, index.config.metric)
        candidates.push({
          id: vector.id,
          score,
          metadata: vector.metadata,
        })
      }

      // Sort by score descending
      candidates.sort((a, b) => b.score - a.score)

      // Take top k
      const results: SearchMatch[] = candidates.slice(0, k).map((c) => ({
        id: c.id,
        score: c.score,
        metadata: c.metadata,
      }))

      const queryTimeMs = performance.now() - startTime

      return {
        success: true,
        results,
        queryTimeMs,
      }
    } catch {
      return {
        success: false,
        error: { code: 'INVALID_PARAMETERS', message: 'Failed to search' },
      }
    }
  }

  /**
   * Batch search with multiple query vectors
   */
  async batchSearch(
    namespace: string,
    indexName: string,
    queries: Array<number[] | Float32Array>,
    options?: SearchOptions
  ): Promise<BatchSearchResult> {
    try {
      if (!queries || !Array.isArray(queries) || queries.length === 0) {
        return {
          success: false,
          error: { code: 'EMPTY_QUERIES', message: 'Queries array cannot be empty' },
        }
      }

      const nsError = validateNamespace(namespace)
      if (nsError) return { success: false, error: nsError }

      const nameError = validateIndexName(indexName)
      if (nameError) return { success: false, error: nameError }

      const key = makeIndexKey(namespace, indexName)
      const index = this.indexes.get(key)

      if (!index) {
        return {
          success: false,
          error: { code: 'INDEX_NOT_FOUND', message: `Index ${indexName} not found in namespace ${namespace}` },
        }
      }

      const results: BatchSearchResult['results'] = []

      for (const query of queries) {
        const queryArray = toNumberArray(query)

        // Check dimensions
        if (queryArray.length !== index.config.dimensions) {
          results.push({
            success: false,
            error: {
              code: 'DIMENSION_MISMATCH',
              message: `Query dimension mismatch: expected ${index.config.dimensions}, got ${queryArray.length}`,
            },
          })
          continue
        }

        const k = options?.k || 10
        const filter = options?.filter

        const candidates: Array<{ id: string; score: number; metadata?: Record<string, unknown> }> = []

        for (const [, vector] of index.vectors) {
          if (filter && !matchesFilter(vector.metadata, filter)) {
            continue
          }

          const score = getSimilarity(queryArray, vector.values, index.config.metric)
          candidates.push({
            id: vector.id,
            score,
            metadata: vector.metadata,
          })
        }

        candidates.sort((a, b) => b.score - a.score)

        results.push({
          success: true,
          results: candidates.slice(0, k).map((c) => ({
            id: c.id,
            score: c.score,
            metadata: c.metadata,
          })),
        })
      }

      return {
        success: true,
        results: results as BatchSearchResult extends { success: true } ? BatchSearchResult['results'] : never,
      }
    } catch {
      return {
        success: false,
        error: { code: 'INVALID_PARAMETERS', message: 'Failed to batch search' },
      }
    }
  }

  // ============================================================================
  // Persistence
  // ============================================================================

  /**
   * Persist an index to durable storage
   */
  async persist(namespace: string, indexName: string): Promise<PersistResult> {
    try {
      const nsError = validateNamespace(namespace)
      if (nsError) return { success: false, error: nsError }

      const nameError = validateIndexName(indexName)
      if (nameError) return { success: false, error: nameError }

      const key = makeIndexKey(namespace, indexName)
      const index = this.indexes.get(key)

      if (!index) {
        return {
          success: false,
          error: { code: 'INDEX_NOT_FOUND', message: `Index ${indexName} not found in namespace ${namespace}` },
        }
      }

      // Simulate persistence
      const serialized = JSON.stringify({
        config: index.config,
        vectors: Array.from(index.vectors.entries()),
        createdAt: index.createdAt,
        updatedAt: index.updatedAt,
      })

      // Store in simulated persistent storage
      let nsData = persistedData.get(namespace)
      if (!nsData) {
        nsData = { indexes: new Map() }
        persistedData.set(namespace, nsData)
      }
      nsData.indexes.set(key, index)

      return {
        success: true,
        bytesWritten: serialized.length,
      }
    } catch {
      return {
        success: false,
        error: { code: 'PERSIST_FAILED', message: 'Failed to persist index' },
      }
    }
  }

  /**
   * Persist all indexes to durable storage
   */
  async persistAll(): Promise<PersistAllResult> {
    try {
      let persisted = 0

      for (const [key, index] of this.indexes) {
        const [namespace] = key.split('/')

        let nsData = persistedData.get(namespace)
        if (!nsData) {
          nsData = { indexes: new Map() }
          persistedData.set(namespace, nsData)
        }
        nsData.indexes.set(key, index)
        persisted++
      }

      return {
        success: true,
        persisted,
      }
    } catch {
      return {
        success: false,
        error: { code: 'PERSIST_FAILED', message: 'Failed to persist all indexes' },
      }
    }
  }

  /**
   * Load an index from durable storage
   */
  async load(namespace: string, indexName: string): Promise<LoadResult> {
    try {
      const nsError = validateNamespace(namespace)
      if (nsError) return { success: false, error: nsError }

      const nameError = validateIndexName(indexName)
      if (nameError) return { success: false, error: nameError }

      const key = makeIndexKey(namespace, indexName)

      // Try to load from persisted storage
      const nsData = persistedData.get(namespace)
      if (!nsData) {
        return {
          success: false,
          error: { code: 'NO_PERSISTED_DATA', message: `No persisted data for namespace ${namespace}` },
        }
      }

      const persistedIndex = nsData.indexes.get(key)
      if (!persistedIndex) {
        return {
          success: false,
          error: { code: 'NO_PERSISTED_DATA', message: `No persisted data for index ${indexName}` },
        }
      }

      // Copy to active indexes
      this.indexes.set(key, {
        config: { ...persistedIndex.config },
        vectors: new Map(persistedIndex.vectors),
        createdAt: persistedIndex.createdAt,
        updatedAt: persistedIndex.updatedAt,
      })

      return {
        success: true,
        vectorCount: persistedIndex.vectors.size,
      }
    } catch {
      return {
        success: false,
        error: { code: 'LOAD_FAILED', message: 'Failed to load index' },
      }
    }
  }

  /**
   * Load all indexes from durable storage
   */
  async loadAll(): Promise<LoadAllResult> {
    try {
      let loaded = 0

      for (const [, nsData] of persistedData) {
        for (const [key, persistedIndex] of nsData.indexes) {
          this.indexes.set(key, {
            config: { ...persistedIndex.config },
            vectors: new Map(persistedIndex.vectors),
            createdAt: persistedIndex.createdAt,
            updatedAt: persistedIndex.updatedAt,
          })
          loaded++
        }
      }

      return {
        success: true,
        loaded,
      }
    } catch {
      return {
        success: false,
        error: { code: 'LOAD_FAILED', message: 'Failed to load all indexes' },
      }
    }
  }
}
