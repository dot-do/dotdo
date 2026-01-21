/**
 * DO Sharding Support (do-rljr.4)
 *
 * Provides sharding capabilities beyond simple namespace-based routing.
 * Supports consistent hashing to distribute load across multiple DO instances.
 *
 * Current routing: tenant.api.dotdo.dev → DO('tenant')
 * With sharding: tenant.api.dotdo.dev/users/123 → DO('tenant:user:shard-2')
 *
 * Sharding strategies:
 * - Namespace-only (default): DO('tenant')
 * - Entity-based: DO('tenant:entity-type:shard-N')
 * - Key-based: DO('tenant:custom-key:shard-N')
 * - Composite: DO('tenant:entity:key:shard-N')
 */

/**
 * Shard key configuration
 */
export interface ShardKeyConfig {
  /** Type of sharding: by entity type, by custom key, or composite */
  type: 'entity' | 'key' | 'composite'
  /** Number of shards for this configuration */
  shardCount: number
  /** Extract key from request/context */
  extractKey?: (ctx: ShardContext) => string | undefined
}

/**
 * Context for shard key extraction
 */
export interface ShardContext {
  /** Namespace (from subdomain) */
  namespace: string
  /** Request path */
  path: string
  /** URL search params */
  params?: URLSearchParams
  /** Request headers */
  headers?: Headers
  /** Entity type (if known from route) */
  entityType?: string
  /** Entity ID (if known from route) */
  entityId?: string
  /** Custom shard key override */
  shardKey?: string
}

/**
 * Shard routing result
 */
export interface ShardResult {
  /** Full DO name to use */
  doName: string
  /** Shard index (0-based) */
  shardIndex: number
  /** Whether sharding was applied */
  sharded: boolean
  /** Key used for sharding */
  key?: string
}

/**
 * Shard router configuration
 */
export interface ShardRouterConfig {
  /** Default number of shards */
  defaultShardCount: number
  /** Entity-specific shard configurations */
  entityShards?: Record<string, number>
  /** Custom shard key extractors by path pattern */
  keyExtractors?: Record<string, (ctx: ShardContext) => string | undefined>
  /** Separator for DO name components (default: ':') */
  separator?: string
  /** Enable sharding (default: true) */
  enabled?: boolean
}

/**
 * Default configuration
 */
const DEFAULT_CONFIG: Required<ShardRouterConfig> = {
  defaultShardCount: 16,
  entityShards: {},
  keyExtractors: {},
  separator: ':',
  enabled: true,
}

/**
 * FNV-1a hash - fast, simple, good distribution
 * Used for consistent hashing to distribute keys across shards
 */
export function fnv1aHash(str: string): number {
  const FNV_OFFSET_BASIS = 2166136261
  const FNV_PRIME = 16777619

  let hash = FNV_OFFSET_BASIS

  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i)
    hash = (hash * FNV_PRIME) >>> 0 // Convert to unsigned 32-bit
  }

  return hash
}

/**
 * Get shard index for a key using consistent hashing
 * @param key - The key to hash
 * @param shardCount - Number of shards
 * @returns Shard index (0 to shardCount - 1)
 */
export function getShardIndex(key: string, shardCount: number): number {
  if (shardCount <= 0) {
    throw new Error('Shard count must be positive')
  }
  if (shardCount === 1) {
    return 0
  }

  const hash = fnv1aHash(key)
  return hash % shardCount
}

/**
 * ShardRouter - Routes requests to sharded DO instances
 *
 * @example
 * ```typescript
 * const router = new ShardRouter({
 *   defaultShardCount: 16,
 *   entityShards: {
 *     'users': 32,      // Users sharded across 32 DOs
 *     'orders': 64,     // Orders across 64 DOs
 *     'analytics': 4,   // Analytics across 4 DOs
 *   }
 * })
 *
 * // Route a request
 * const { doName } = router.route({
 *   namespace: 'acme',
 *   path: '/users/user-123',
 *   entityType: 'users',
 *   entityId: 'user-123',
 * })
 * // doName might be 'acme:users:shard-7'
 * ```
 */
export class ShardRouter {
  private config: Required<ShardRouterConfig>

  constructor(config: Partial<ShardRouterConfig> = {}) {
    this.config = {
      ...DEFAULT_CONFIG,
      ...config,
      entityShards: {
        ...DEFAULT_CONFIG.entityShards,
        ...config.entityShards,
      },
      keyExtractors: {
        ...DEFAULT_CONFIG.keyExtractors,
        ...config.keyExtractors,
      },
    }
  }

  /**
   * Get shard count for an entity type
   */
  getShardCount(entityType?: string): number {
    if (entityType && this.config.entityShards[entityType] !== undefined) {
      return this.config.entityShards[entityType]
    }
    return this.config.defaultShardCount
  }

  /**
   * Extract shard key from context
   *
   * Priority:
   * 1. Explicit shardKey in context
   * 2. Custom key extractor for path
   * 3. EntityId if available
   * 4. Path-based extraction
   */
  extractKey(ctx: ShardContext): string | undefined {
    // 1. Explicit shard key
    if (ctx.shardKey) {
      return ctx.shardKey
    }

    // 2. Custom key extractor
    for (const [pattern, extractor] of Object.entries(this.config.keyExtractors)) {
      if (this.matchPattern(ctx.path, pattern)) {
        const key = extractor(ctx)
        if (key) return key
      }
    }

    // 3. Entity ID
    if (ctx.entityId) {
      return ctx.entityId
    }

    // 4. Path-based extraction (e.g., /users/123 → '123')
    return this.extractKeyFromPath(ctx.path)
  }

  /**
   * Match a path against a pattern
   * Supports simple wildcards: /users/* matches /users/123
   */
  private matchPattern(path: string, pattern: string): boolean {
    const patternParts = pattern.split('/')
    const pathParts = path.split('/')

    if (patternParts.length !== pathParts.length) {
      return false
    }

    for (let i = 0; i < patternParts.length; i++) {
      if (patternParts[i] === '*') continue
      if (patternParts[i] !== pathParts[i]) return false
    }

    return true
  }

  /**
   * Extract a key from the path
   * Default: uses the last path segment that looks like an ID
   */
  private extractKeyFromPath(path: string): string | undefined {
    const segments = path.split('/').filter(Boolean)

    // Look for ID-like segments (not pure route names)
    for (let i = segments.length - 1; i >= 0; i--) {
      const segment = segments[i]!
      // Skip common route names
      if (['api', 'v1', 'v2', 'rpc'].includes(segment)) continue
      // Return if it looks like an ID (has numbers, dashes, or is long)
      if (/\d/.test(segment) || segment.includes('-') || segment.length > 20) {
        return segment
      }
    }

    return undefined
  }

  /**
   * Extract entity type from path
   * Default: uses the first non-api path segment
   */
  private extractEntityType(path: string): string | undefined {
    const segments = path.split('/').filter(Boolean)

    for (const segment of segments) {
      // Skip common prefixes
      if (['api', 'v1', 'v2', 'rpc'].includes(segment)) continue
      // Return the first entity-like segment
      if (/^[a-z]+$/i.test(segment)) {
        return segment
      }
    }

    return undefined
  }

  /**
   * Route a request to the appropriate shard
   *
   * @param ctx - Shard context with request information
   * @returns Shard routing result with DO name
   */
  route(ctx: ShardContext): ShardResult {
    const { namespace, path } = ctx
    const separator = this.config.separator

    // If sharding is disabled, return namespace only
    if (!this.config.enabled) {
      return {
        doName: namespace,
        shardIndex: 0,
        sharded: false,
      }
    }

    // Extract entity type
    const entityType = ctx.entityType || this.extractEntityType(path)

    // Extract shard key
    const key = this.extractKey(ctx)

    // If no key found, return namespace only
    if (!key) {
      return {
        doName: namespace,
        shardIndex: 0,
        sharded: false,
      }
    }

    // Get shard count for this entity type
    const shardCount = this.getShardCount(entityType)

    // Calculate shard index
    const shardIndex = getShardIndex(key, shardCount)

    // Build DO name
    const parts = [namespace]
    if (entityType) {
      parts.push(entityType)
    }
    parts.push(`shard-${shardIndex}`)

    return {
      doName: parts.join(separator),
      shardIndex,
      sharded: true,
      key,
    }
  }

  /**
   * Get the DO stub for a sharded request
   *
   * @param env - Worker environment with DO binding
   * @param ctx - Shard context
   * @param binding - Name of the DO binding (default: 'DO')
   * @returns DO stub
   */
  getStub<T extends DurableObjectNamespace>(
    env: Record<string, T>,
    ctx: ShardContext,
    binding: string = 'DO'
  ): DurableObjectStub {
    const ns = env[binding]
    if (!ns) {
      throw new Error(`DO binding '${binding}' not found in environment`)
    }

    const { doName } = this.route(ctx)
    const id = ns.idFromName(doName)
    return ns.get(id)
  }

  /**
   * Create a shard-aware fetch handler
   *
   * @example
   * ```typescript
   * const router = new ShardRouter({ defaultShardCount: 16 })
   *
   * export default {
   *   fetch: router.createFetchHandler('DO')
   * }
   * ```
   */
  createFetchHandler(binding: string = 'DO') {
    return async (
      request: Request,
      env: Record<string, DurableObjectNamespace>
    ): Promise<Response> => {
      const url = new URL(request.url)
      const hostParts = url.hostname.split('.')
      const namespace = hostParts.length > 2 && hostParts[0] ? hostParts[0] : 'default'

      const ctx: ShardContext = {
        namespace,
        path: url.pathname,
        params: url.searchParams,
        headers: request.headers,
      }

      const stub = this.getStub(env, ctx, binding)
      return stub.fetch(request)
    }
  }
}

/**
 * Create a simple shard router with default configuration
 */
export function createShardRouter(config?: Partial<ShardRouterConfig>): ShardRouter {
  return new ShardRouter(config)
}

/**
 * Middleware for Hono to add shard context
 *
 * @example
 * ```typescript
 * import { shardMiddleware } from '@dotdo/do'
 *
 * const router = new ShardRouter({ defaultShardCount: 16 })
 * app.use('*', shardMiddleware(router))
 *
 * app.get('/users/:id', (c) => {
 *   const shardResult = c.get('shard')
 *   // shardResult.doName, shardResult.shardIndex, etc.
 * })
 * ```
 */
/**
 * Hono Context interface for shard middleware
 */
interface HonoShardContext {
  req: {
    url: string
    headers: Headers
    param: (name: string) => string | undefined
  }
  set: (key: string, value: unknown) => void
}

export function shardMiddleware(router: ShardRouter) {
  return async (c: HonoShardContext, next: () => Promise<void>) => {
    const url = new URL(c.req.url)
    const hostParts = url.hostname.split('.')
    const namespace = hostParts.length > 2 && hostParts[0] ? hostParts[0] : 'default'

    const entityType = c.req.param('entityType')
    const entityId = c.req.param('id') || c.req.param('entityId')
    const ctx: ShardContext = {
      namespace,
      path: url.pathname,
      params: url.searchParams,
      headers: c.req.headers,
      ...(entityType && { entityType }),
      ...(entityId && { entityId }),
    }

    const result = router.route(ctx)
    c.set('shard', result)
    c.set('shardContext', ctx)

    await next()
  }
}

/**
 * Route to shard by user ID header
 *
 * @example
 * ```typescript
 * const router = new ShardRouter({
 *   keyExtractors: {
 *     '/api/*': extractUserIdFromHeader,
 *   }
 * })
 * ```
 */
export function extractUserIdFromHeader(ctx: ShardContext): string | undefined {
  return ctx.headers?.get('X-User-ID') || ctx.headers?.get('Authorization')?.split(' ')[1]
}

/**
 * Route to shard by query parameter
 *
 * @example
 * ```typescript
 * const router = new ShardRouter({
 *   keyExtractors: {
 *     '/search': extractShardFromQuery('tenant_id'),
 *   }
 * })
 * ```
 */
export function extractShardFromQuery(paramName: string) {
  return (ctx: ShardContext): string | undefined => {
    return ctx.params?.get(paramName) || undefined
  }
}

// ============================================================================
// Load Metrics Store (do-ftgn)
// ============================================================================

export interface LoadMetricsStoreConfig {
  loadWeights?: Record<string, number>
  decayFactor?: number
  decayIntervalMs?: number
}

export interface LeastLoadedResult {
  shardIndex: number
  doName: string
  load: number
}

export class LoadMetricsStore {
  private loads: Map<string, number> = new Map()
  private metrics: Map<string, Map<string, number>> = new Map()
  private config: Required<LoadMetricsStoreConfig>
  private lastDecayTime: number = Date.now()

  constructor(config: LoadMetricsStoreConfig = {}) {
    this.config = {
      loadWeights: config.loadWeights ?? { requests: 1 },
      decayFactor: config.decayFactor ?? 0.9,
      decayIntervalMs: config.decayIntervalMs ?? 60000,
    }
  }

  recordLoad(doName: string, load: number): void {
    this.loads.set(doName, load)
  }

  recordRequest(doName: string): void {
    const current = this.loads.get(doName) ?? 0
    this.loads.set(doName, current + 1)
  }

  getLoad(doName: string): number {
    return this.loads.get(doName) ?? 0
  }

  recordMetric(doName: string, metricType: string, value: number): void {
    if (!this.metrics.has(doName)) {
      this.metrics.set(doName, new Map())
    }
    const shardMetrics = this.metrics.get(doName)
    if (shardMetrics) {
      shardMetrics.set(metricType, value)
    }
  }

  getMetric(doName: string, metricType: string): number {
    return this.metrics.get(doName)?.get(metricType) ?? 0
  }

  getCompositeLoad(doName: string): number {
    const shardMetrics = this.metrics.get(doName)
    if (!shardMetrics) return 0

    let compositeLoad = 0
    for (const [metricType, value] of shardMetrics) {
      const weight = this.config.loadWeights[metricType] ?? 1
      compositeLoad += value * weight
    }
    return compositeLoad
  }

  getShardLoads(
    namespace: string,
    entityType: string,
    shardCount: number
  ): Record<string, number> {
    const loads: Record<string, number> = {}
    for (let i = 0; i < shardCount; i++) {
      const doName = `${namespace}:${entityType}:shard-${i}`
      loads[doName] = this.getLoad(doName)
    }
    return loads
  }

  findLeastLoaded(
    namespace: string,
    entityType: string,
    shardCount: number
  ): LeastLoadedResult {
    let minLoad = Infinity
    let minIndex = 0
    let minDoName = `${namespace}:${entityType}:shard-0`

    for (let i = 0; i < shardCount; i++) {
      const doName = `${namespace}:${entityType}:shard-${i}`
      const load = this.getLoad(doName)
      if (load < minLoad) {
        minLoad = load
        minIndex = i
        minDoName = doName
      }
    }

    return {
      shardIndex: minIndex,
      doName: minDoName,
      load: minLoad === Infinity ? 0 : minLoad,
    }
  }

  applyDecay(): void {
    const now = Date.now()
    const elapsed = now - this.lastDecayTime

    if (elapsed >= this.config.decayIntervalMs) {
      const decayMultiplier = this.config.decayFactor

      for (const [doName, load] of this.loads) {
        this.loads.set(doName, Math.floor(load * decayMultiplier))
      }

      for (const [, shardMetrics] of this.metrics) {
        for (const [metricType, value] of shardMetrics) {
          shardMetrics.set(metricType, Math.floor(value * decayMultiplier))
        }
      }

      this.lastDecayTime = now
    }
  }

  reset(): void {
    this.loads.clear()
    this.metrics.clear()
    this.lastDecayTime = Date.now()
  }

  getSnapshot(): Record<string, number> {
    const snapshot: Record<string, number> = {}
    for (const [doName, load] of this.loads) {
      snapshot[doName] = load
    }
    return snapshot
  }
}

// ============================================================================
// Load Balanced Router (do-ftgn)
// ============================================================================

export interface LoadBalanceTelemetryEvent {
  type: 'load_balance_decision'
  namespace: string
  entityType?: string | undefined
  selectedShard: number
  selectedDoName: string
  loadSnapshot: Record<string, number>
  strategy: 'least-loaded' | 'weighted' | 'round-robin'
  timestamp: number
}

export interface LoadBalancedShardResult extends ShardResult {
  loadBalanced: boolean
}

export interface LoadBalancedRouterConfig extends ShardRouterConfig {
  metricsStore?: LoadMetricsStore
  strategy?: 'least-loaded' | 'weighted' | 'round-robin'
  weights?: Record<string, number>
  onTelemetry?: (event: LoadBalanceTelemetryEvent) => void
}

export class LoadBalancedRouter extends ShardRouter {
  private metricsStore: LoadMetricsStore
  private lbConfig: LoadBalancedRouterConfig
  private roundRobinCounter: Map<string, number> = new Map()

  constructor(config: Partial<LoadBalancedRouterConfig> & { defaultShardCount?: number } = {}) {
    super({ defaultShardCount: config.defaultShardCount ?? 1, ...config } as LoadBalancedRouterConfig)
    this.lbConfig = {
      defaultShardCount: config.defaultShardCount ?? 1,
      strategy: config.strategy ?? 'least-loaded',
      weights: config.weights ?? {},
      metricsStore: config.metricsStore,
      onTelemetry: config.onTelemetry,
      separator: config.separator,
      enabled: config.enabled,
    } as LoadBalancedRouterConfig
    this.metricsStore = config.metricsStore ?? new LoadMetricsStore()
  }

  route(ctx: ShardContext): LoadBalancedShardResult {
    const { namespace, path } = ctx
    const separator = (this as unknown as { config: ShardRouterConfig }).config?.separator ?? ':'

    if ((this as unknown as { config: ShardRouterConfig }).config?.enabled === false) {
      return {
        doName: namespace,
        shardIndex: 0,
        sharded: false,
        loadBalanced: false,
      }
    }

    const entityType =
      ctx.entityType ||
      (
        this as unknown as { extractEntityType: (path: string) => string | undefined }
      ).extractEntityType?.(path)

    const key = this.extractKey(ctx)

    if (ctx.entityId || key) {
      const baseResult = super.route(ctx)
      return {
        ...baseResult,
        loadBalanced: false,
      }
    }

    const shardCount = this.getShardCount(entityType)
    const { shardIndex, doName } = this.selectShard(
      namespace,
      entityType,
      shardCount,
      separator
    )

    const loadSnapshot = this.buildLoadSnapshot(
      namespace,
      entityType,
      shardCount,
      separator
    )

    if (this.lbConfig.onTelemetry) {
      this.lbConfig.onTelemetry({
        type: 'load_balance_decision',
        namespace,
        entityType,
        selectedShard: shardIndex,
        selectedDoName: doName,
        loadSnapshot,
        strategy: this.lbConfig.strategy!,
        timestamp: Date.now(),
      })
    }

    return {
      doName,
      shardIndex,
      sharded: true,
      loadBalanced: true,
    }
  }

  private selectShard(
    namespace: string,
    entityType: string | undefined,
    shardCount: number,
    separator: string
  ): { shardIndex: number; doName: string } {
    const prefix = entityType
      ? `${namespace}${separator}${entityType}`
      : namespace

    switch (this.lbConfig.strategy) {
      case 'weighted':
        return this.selectWeightedShard(prefix, shardCount, separator)
      case 'round-robin':
        return this.selectRoundRobinShard(prefix, shardCount, separator)
      case 'least-loaded':
      default:
        return this.selectLeastLoadedShard(prefix, shardCount, separator)
    }
  }

  private selectLeastLoadedShard(
    prefix: string,
    shardCount: number,
    separator: string
  ): { shardIndex: number; doName: string } {
    let minLoad = Infinity
    let minIndex = 0
    const equalLoadIndices: number[] = []

    for (let i = 0; i < shardCount; i++) {
      const doName = `${prefix}${separator}shard-${i}`
      const load = this.metricsStore.getLoad(doName)

      if (load < minLoad) {
        minLoad = load
        minIndex = i
        equalLoadIndices.length = 0
        equalLoadIndices.push(i)
      } else if (load === minLoad) {
        equalLoadIndices.push(i)
      }
    }

    if (equalLoadIndices.length > 1) {
      const rrKey = `${prefix}:rr`
      const rrIndex =
        (this.roundRobinCounter.get(rrKey) ?? 0) % equalLoadIndices.length
      this.roundRobinCounter.set(rrKey, rrIndex + 1)
      minIndex = equalLoadIndices[rrIndex] ?? minIndex
    }

    return {
      shardIndex: minIndex,
      doName: `${prefix}${separator}shard-${minIndex}`,
    }
  }

  private selectWeightedShard(
    prefix: string,
    shardCount: number,
    separator: string
  ): { shardIndex: number; doName: string } {
    let minEffectiveLoad = Infinity
    let minIndex = 0

    for (let i = 0; i < shardCount; i++) {
      const doName = `${prefix}${separator}shard-${i}`
      const load = this.metricsStore.getLoad(doName)
      const weight = this.lbConfig.weights?.[doName] ?? 1
      const effectiveLoad = load / weight

      if (effectiveLoad < minEffectiveLoad) {
        minEffectiveLoad = effectiveLoad
        minIndex = i
      }
    }

    return {
      shardIndex: minIndex,
      doName: `${prefix}${separator}shard-${minIndex}`,
    }
  }

  private selectRoundRobinShard(
    prefix: string,
    shardCount: number,
    separator: string
  ): { shardIndex: number; doName: string } {
    const rrKey = `${prefix}:rr`
    const index = (this.roundRobinCounter.get(rrKey) ?? 0) % shardCount
    this.roundRobinCounter.set(rrKey, index + 1)

    return {
      shardIndex: index,
      doName: `${prefix}${separator}shard-${index}`,
    }
  }

  private buildLoadSnapshot(
    namespace: string,
    entityType: string | undefined,
    shardCount: number,
    separator: string
  ): Record<string, number> {
    const prefix = entityType
      ? `${namespace}${separator}${entityType}`
      : namespace
    const snapshot: Record<string, number> = {}

    for (let i = 0; i < shardCount; i++) {
      const doName = `${prefix}${separator}shard-${i}`
      snapshot[doName] = this.metricsStore.getLoad(doName)
    }

    return snapshot
  }

  getMetricsStore(): LoadMetricsStore {
    return this.metricsStore
  }
}

export function createLoadBalancedRouter(
  config?: LoadBalancedRouterConfig
): LoadBalancedRouter {
  return new LoadBalancedRouter(config)
}

// ============================================================================
// Dynamic Shard Rebalancing (do-8x8l)
// ============================================================================

/**
 * Health status for a shard
 */
export type ShardHealthStatus = 'healthy' | 'degraded' | 'unhealthy' | 'unknown'

/**
 * Health metrics for a single shard
 */
export interface ShardHealthMetrics {
  /** Shard identifier (e.g., 'acme:users:shard-0') */
  shardId: string
  /** Average response latency in milliseconds */
  latencyMs: number
  /** Error rate (0-1 range, e.g., 0.05 = 5% errors) */
  errorRate: number
  /** Storage usage in bytes */
  storageBytes: number
  /** Storage usage percentage (0-1) */
  storagePercent: number
  /** Active connections count */
  activeConnections: number
  /** Requests per second */
  requestsPerSecond: number
  /** Last update timestamp */
  lastUpdated: number
  /** Computed health status */
  status: ShardHealthStatus
  /** Health score (0-100, higher is better) */
  healthScore: number
}

/**
 * Configuration for shard health monitoring
 */
export interface ShardHealthConfig {
  /** Latency threshold for degraded status (ms) */
  latencyDegradedThreshold?: number
  /** Latency threshold for unhealthy status (ms) */
  latencyUnhealthyThreshold?: number
  /** Error rate threshold for degraded status (0-1) */
  errorRateDegradedThreshold?: number
  /** Error rate threshold for unhealthy status (0-1) */
  errorRateUnhealthyThreshold?: number
  /** Storage threshold for degraded status (0-1) */
  storageDegradedThreshold?: number
  /** Storage threshold for unhealthy status (0-1) */
  storageUnhealthyThreshold?: number
  /** Health score weights for different metrics */
  healthScoreWeights?: {
    latency?: number
    errorRate?: number
    storage?: number
    connections?: number
  }
  /** How long before metrics are considered stale (ms) */
  staleThresholdMs?: number
}

const DEFAULT_HEALTH_CONFIG: Required<ShardHealthConfig> = {
  latencyDegradedThreshold: 500,
  latencyUnhealthyThreshold: 2000,
  errorRateDegradedThreshold: 0.05,
  errorRateUnhealthyThreshold: 0.2,
  storageDegradedThreshold: 0.7,
  storageUnhealthyThreshold: 0.9,
  healthScoreWeights: {
    latency: 0.3,
    errorRate: 0.4,
    storage: 0.2,
    connections: 0.1,
  },
  staleThresholdMs: 60000,
}

/**
 * ShardHealthMonitor - Monitors health of shards for intelligent routing
 *
 * Tracks latency, error rates, storage usage, and connections to compute
 * health scores and detect hot-spots or degraded shards.
 *
 * @example
 * ```typescript
 * const monitor = new ShardHealthMonitor()
 *
 * // Record metrics from shard responses
 * monitor.recordLatency('acme:users:shard-0', 45)
 * monitor.recordError('acme:users:shard-1')
 * monitor.recordStorage('acme:users:shard-0', 1024 * 1024 * 500, 0.5)
 *
 * // Get health status
 * const metrics = monitor.getHealthMetrics('acme:users:shard-0')
 * const unhealthy = monitor.getUnhealthyShards()
 * ```
 */
export class ShardHealthMonitor {
  private metrics: Map<string, ShardHealthMetrics> = new Map()
  private latencyWindow: Map<string, number[]> = new Map()
  private errorWindow: Map<string, { errors: number; total: number }> = new Map()
  private config: Required<ShardHealthConfig>

  constructor(config: ShardHealthConfig = {}) {
    this.config = {
      ...DEFAULT_HEALTH_CONFIG,
      ...config,
      healthScoreWeights: {
        ...DEFAULT_HEALTH_CONFIG.healthScoreWeights,
        ...config.healthScoreWeights,
      },
    }
  }

  /**
   * Record a latency measurement for a shard
   */
  recordLatency(shardId: string, latencyMs: number): void {
    const window = this.latencyWindow.get(shardId) ?? []
    window.push(latencyMs)
    // Keep sliding window of last 100 measurements
    if (window.length > 100) {
      window.shift()
    }
    this.latencyWindow.set(shardId, window)
    this.updateMetrics(shardId)
  }

  /**
   * Record a successful request (for error rate calculation)
   */
  recordSuccess(shardId: string): void {
    const window = this.errorWindow.get(shardId) ?? { errors: 0, total: 0 }
    window.total++
    this.errorWindow.set(shardId, window)
    this.updateMetrics(shardId)
  }

  /**
   * Record an error for a shard
   */
  recordError(shardId: string): void {
    const window = this.errorWindow.get(shardId) ?? { errors: 0, total: 0 }
    window.errors++
    window.total++
    this.errorWindow.set(shardId, window)
    this.updateMetrics(shardId)
  }

  /**
   * Record storage usage for a shard
   */
  recordStorage(shardId: string, bytes: number, percent: number): void {
    const current = this.getOrCreateMetrics(shardId)
    current.storageBytes = bytes
    current.storagePercent = Math.max(0, Math.min(1, percent))
    this.updateMetrics(shardId)
  }

  /**
   * Record active connections for a shard
   */
  recordConnections(shardId: string, count: number): void {
    const current = this.getOrCreateMetrics(shardId)
    current.activeConnections = count
    this.updateMetrics(shardId)
  }

  /**
   * Record requests per second for a shard
   */
  recordRequestsPerSecond(shardId: string, rps: number): void {
    const current = this.getOrCreateMetrics(shardId)
    current.requestsPerSecond = rps
    this.updateMetrics(shardId)
  }

  /**
   * Get health metrics for a specific shard
   */
  getHealthMetrics(shardId: string): ShardHealthMetrics | undefined {
    return this.metrics.get(shardId)
  }

  /**
   * Get all shard health metrics
   */
  getAllHealthMetrics(): Map<string, ShardHealthMetrics> {
    return new Map(this.metrics)
  }

  /**
   * Get shards with unhealthy status
   */
  getUnhealthyShards(): ShardHealthMetrics[] {
    return Array.from(this.metrics.values()).filter(
      (m) => m.status === 'unhealthy'
    )
  }

  /**
   * Get shards with degraded or unhealthy status
   */
  getDegradedShards(): ShardHealthMetrics[] {
    return Array.from(this.metrics.values()).filter(
      (m) => m.status === 'degraded' || m.status === 'unhealthy'
    )
  }

  /**
   * Get the healthiest shard from a set of candidates
   */
  getHealthiestShard(shardIds: string[]): string | undefined {
    let best: { id: string; score: number } | undefined

    for (const id of shardIds) {
      const metrics = this.metrics.get(id)
      const score = metrics?.healthScore ?? 100 // Unknown shards assumed healthy
      if (!best || score > best.score) {
        best = { id, score }
      }
    }

    return best?.id
  }

  /**
   * Check if a shard is healthy enough for routing
   */
  isShardHealthy(shardId: string): boolean {
    const metrics = this.metrics.get(shardId)
    if (!metrics) return true // Unknown shards assumed healthy
    return metrics.status !== 'unhealthy'
  }

  /**
   * Reset all metrics
   */
  reset(): void {
    this.metrics.clear()
    this.latencyWindow.clear()
    this.errorWindow.clear()
  }

  private getOrCreateMetrics(shardId: string): ShardHealthMetrics {
    let metrics = this.metrics.get(shardId)
    if (!metrics) {
      metrics = {
        shardId,
        latencyMs: 0,
        errorRate: 0,
        storageBytes: 0,
        storagePercent: 0,
        activeConnections: 0,
        requestsPerSecond: 0,
        lastUpdated: Date.now(),
        status: 'unknown',
        healthScore: 100,
      }
      this.metrics.set(shardId, metrics)
    }
    return metrics
  }

  private updateMetrics(shardId: string): void {
    const metrics = this.getOrCreateMetrics(shardId)

    // Calculate average latency
    const latencyWindow = this.latencyWindow.get(shardId) ?? []
    if (latencyWindow.length > 0) {
      metrics.latencyMs =
        latencyWindow.reduce((a, b) => a + b, 0) / latencyWindow.length
    }

    // Calculate error rate
    const errorWindow = this.errorWindow.get(shardId)
    if (errorWindow && errorWindow.total > 0) {
      metrics.errorRate = errorWindow.errors / errorWindow.total
    }

    // Update timestamp
    metrics.lastUpdated = Date.now()

    // Compute health score and status
    metrics.healthScore = this.computeHealthScore(metrics)
    metrics.status = this.computeHealthStatus(metrics)
  }

  private computeHealthScore(metrics: ShardHealthMetrics): number {
    const weights = this.config.healthScoreWeights

    // Latency score (0-100, lower latency = higher score)
    const latencyScore = Math.max(
      0,
      100 - (metrics.latencyMs / this.config.latencyUnhealthyThreshold) * 100
    )

    // Error rate score (0-100, lower error rate = higher score)
    const errorScore = Math.max(
      0,
      100 - (metrics.errorRate / this.config.errorRateUnhealthyThreshold) * 100
    )

    // Storage score (0-100, lower usage = higher score)
    const storageScore = Math.max(0, 100 - metrics.storagePercent * 100)

    // Connection score (simple, assume 1000 is max)
    const connectionScore = Math.max(
      0,
      100 - (metrics.activeConnections / 1000) * 100
    )

    // Weighted average
    const totalWeight =
      (weights.latency ?? 0) +
      (weights.errorRate ?? 0) +
      (weights.storage ?? 0) +
      (weights.connections ?? 0)

    if (totalWeight === 0) return 100

    return (
      (latencyScore * (weights.latency ?? 0) +
        errorScore * (weights.errorRate ?? 0) +
        storageScore * (weights.storage ?? 0) +
        connectionScore * (weights.connections ?? 0)) /
      totalWeight
    )
  }

  private computeHealthStatus(metrics: ShardHealthMetrics): ShardHealthStatus {
    // Check for stale metrics
    const age = Date.now() - metrics.lastUpdated
    if (age > this.config.staleThresholdMs) {
      return 'unknown'
    }

    // Check unhealthy thresholds
    if (
      metrics.latencyMs >= this.config.latencyUnhealthyThreshold ||
      metrics.errorRate >= this.config.errorRateUnhealthyThreshold ||
      metrics.storagePercent >= this.config.storageUnhealthyThreshold
    ) {
      return 'unhealthy'
    }

    // Check degraded thresholds
    if (
      metrics.latencyMs >= this.config.latencyDegradedThreshold ||
      metrics.errorRate >= this.config.errorRateDegradedThreshold ||
      metrics.storagePercent >= this.config.storageDegradedThreshold
    ) {
      return 'degraded'
    }

    return 'healthy'
  }
}

// ============================================================================
// Shard Rebalancing (do-8x8l)
// ============================================================================

/**
 * Rebalancing action types
 */
export type RebalanceAction =
  | { type: 'split'; sourceShardId: string; targetShardIds: string[] }
  | { type: 'merge'; sourceShardIds: string[]; targetShardId: string }
  | { type: 'migrate'; sourceShardId: string; targetShardId: string; keys: string[] }
  | { type: 'drain'; shardId: string; targetShardId: string }

/**
 * Rebalancing decision with metadata
 */
export interface RebalanceDecision {
  action: RebalanceAction
  reason: string
  priority: 'critical' | 'high' | 'normal' | 'low'
  estimatedImpact: {
    keysAffected: number
    estimatedDurationMs: number
  }
}

/**
 * Configuration for shard rebalancing
 */
export interface ShardRebalancerConfig {
  /** Minimum number of shards to maintain */
  minShardCount?: number
  /** Maximum number of shards allowed */
  maxShardCount?: number
  /** Load threshold to trigger split (percentage above average) */
  splitThreshold?: number
  /** Load threshold to trigger merge (percentage below average) */
  mergeThreshold?: number
  /** Minimum time between rebalancing operations (ms) */
  cooldownMs?: number
  /** Maximum keys to migrate in a single operation */
  maxMigrationBatchSize?: number
  /** Enable automatic rebalancing */
  autoRebalance?: boolean
}

const DEFAULT_REBALANCER_CONFIG: Required<ShardRebalancerConfig> = {
  minShardCount: 1,
  maxShardCount: 256,
  splitThreshold: 2.0, // 200% of average load
  mergeThreshold: 0.1, // 10% of average load
  cooldownMs: 60000, // 1 minute
  maxMigrationBatchSize: 1000,
  autoRebalance: false,
}

/**
 * Shard registry entry for tracking shard state
 */
export interface ShardRegistryEntry {
  shardId: string
  namespace: string
  entityType?: string
  shardIndex: number
  status: 'active' | 'draining' | 'inactive' | 'migrating'
  keyRange?: { start: string; end: string }
  createdAt: number
  lastActivityAt: number
}

/**
 * Migration task for tracking data movement
 */
export interface MigrationTask {
  id: string
  sourceShardId: string
  targetShardId: string
  status: 'pending' | 'in_progress' | 'completed' | 'failed'
  keyPattern?: string
  keysTotal: number
  keysMigrated: number
  startedAt?: number
  completedAt?: number
  error?: string
}

/**
 * ShardRebalancer - Manages dynamic shard rebalancing
 *
 * Analyzes shard load distribution and generates rebalancing decisions
 * including split, merge, and migration operations.
 *
 * @example
 * ```typescript
 * const rebalancer = new ShardRebalancer({
 *   minShardCount: 4,
 *   maxShardCount: 64,
 *   splitThreshold: 2.0,
 *   mergeThreshold: 0.1,
 * })
 *
 * // Analyze and get rebalancing decisions
 * const decisions = rebalancer.analyze(metricsStore, healthMonitor)
 * for (const decision of decisions) {
 *   console.log(`Action: ${decision.action.type}, Reason: ${decision.reason}`)
 * }
 *
 * // Execute a migration
 * const task = await rebalancer.startMigration('shard-0', 'shard-1', keys)
 * ```
 */
export class ShardRebalancer {
  private config: Required<ShardRebalancerConfig>
  private registry: Map<string, ShardRegistryEntry> = new Map()
  private migrations: Map<string, MigrationTask> = new Map()
  private lastRebalanceTime: number = 0

  constructor(config: ShardRebalancerConfig = {}) {
    this.config = {
      ...DEFAULT_REBALANCER_CONFIG,
      ...config,
    }
  }

  /**
   * Register a shard in the registry
   */
  registerShard(entry: Omit<ShardRegistryEntry, 'createdAt' | 'lastActivityAt'>): void {
    const now = Date.now()
    this.registry.set(entry.shardId, {
      ...entry,
      createdAt: now,
      lastActivityAt: now,
    })
  }

  /**
   * Update shard activity timestamp
   */
  updateShardActivity(shardId: string): void {
    const entry = this.registry.get(shardId)
    if (entry) {
      entry.lastActivityAt = Date.now()
    }
  }

  /**
   * Set shard status
   */
  setShardStatus(shardId: string, status: ShardRegistryEntry['status']): void {
    const entry = this.registry.get(shardId)
    if (entry) {
      entry.status = status
    }
  }

  /**
   * Get shard registry entry
   */
  getShardEntry(shardId: string): ShardRegistryEntry | undefined {
    return this.registry.get(shardId)
  }

  /**
   * Get all active shards for a namespace/entity type
   */
  getActiveShards(namespace: string, entityType?: string): ShardRegistryEntry[] {
    return Array.from(this.registry.values()).filter(
      (e) =>
        e.namespace === namespace &&
        (entityType === undefined || e.entityType === entityType) &&
        e.status === 'active'
    )
  }

  /**
   * Analyze shard distribution and generate rebalancing decisions
   */
  analyze(
    metricsStore: LoadMetricsStore,
    healthMonitor?: ShardHealthMonitor
  ): RebalanceDecision[] {
    // Check cooldown
    const now = Date.now()
    if (now - this.lastRebalanceTime < this.config.cooldownMs) {
      return []
    }

    const decisions: RebalanceDecision[] = []

    // Group shards by namespace and entity type
    const shardGroups = this.groupShardsByPrefix()

    for (const [prefix, shardIds] of shardGroups) {
      const groupDecisions = this.analyzeShardGroup(
        prefix,
        shardIds,
        metricsStore,
        healthMonitor
      )
      decisions.push(...groupDecisions)
    }

    // Sort by priority
    decisions.sort((a, b) => {
      const priorityOrder = { critical: 0, high: 1, normal: 2, low: 3 }
      return priorityOrder[a.priority] - priorityOrder[b.priority]
    })

    return decisions
  }

  private groupShardsByPrefix(): Map<string, string[]> {
    const groups = new Map<string, string[]>()

    for (const entry of this.registry.values()) {
      if (entry.status !== 'active') continue

      const prefix = entry.entityType
        ? `${entry.namespace}:${entry.entityType}`
        : entry.namespace

      const shards = groups.get(prefix) ?? []
      shards.push(entry.shardId)
      groups.set(prefix, shards)
    }

    return groups
  }

  private analyzeShardGroup(
    prefix: string,
    shardIds: string[],
    metricsStore: LoadMetricsStore,
    healthMonitor?: ShardHealthMonitor
  ): RebalanceDecision[] {
    const decisions: RebalanceDecision[] = []

    if (shardIds.length === 0) return decisions

    // Get load for each shard
    const loads: { shardId: string; load: number }[] = shardIds.map((id) => ({
      shardId: id,
      load: metricsStore.getLoad(id),
    }))

    // Calculate average load
    const totalLoad = loads.reduce((sum, l) => sum + l.load, 0)
    const avgLoad = totalLoad / loads.length

    // Identify hot shards that need splitting
    const hotShards = loads.filter(
      (l) => l.load > avgLoad * this.config.splitThreshold
    )

    // Identify cold shards that could be merged
    const coldShards = loads.filter(
      (l) => l.load < avgLoad * this.config.mergeThreshold
    )

    // Check for unhealthy shards that need draining
    if (healthMonitor) {
      for (const { shardId } of loads) {
        const health = healthMonitor.getHealthMetrics(shardId)
        if (health?.status === 'unhealthy') {
          // Find healthiest alternative shard
          const alternatives = shardIds.filter((id) => id !== shardId)
          const target = healthMonitor.getHealthiestShard(alternatives)

          if (target) {
            decisions.push({
              action: { type: 'drain', shardId, targetShardId: target },
              reason: `Shard ${shardId} is unhealthy (health score: ${health.healthScore.toFixed(1)})`,
              priority: 'critical',
              estimatedImpact: {
                keysAffected: 0, // Unknown without key enumeration
                estimatedDurationMs: 30000,
              },
            })
          }
        }
      }
    }

    // Generate split decisions for hot shards
    for (const { shardId, load } of hotShards) {
      if (shardIds.length >= this.config.maxShardCount) {
        continue // Can't split if at max
      }

      const newShardIndex = shardIds.length
      const entry = this.registry.get(shardId)
      const newShardId = entry
        ? `${entry.namespace}:${entry.entityType ?? ''}:shard-${newShardIndex}`.replace('::', ':')
        : `${prefix}:shard-${newShardIndex}`

      decisions.push({
        action: {
          type: 'split',
          sourceShardId: shardId,
          targetShardIds: [shardId, newShardId],
        },
        reason: `Shard ${shardId} has ${((load / avgLoad) * 100).toFixed(0)}% of average load`,
        priority: load > avgLoad * 3 ? 'high' : 'normal',
        estimatedImpact: {
          keysAffected: 0, // Unknown without key enumeration
          estimatedDurationMs: 60000,
        },
      })
    }

    // Generate merge decisions for cold shards
    if (coldShards.length >= 2 && shardIds.length > this.config.minShardCount) {
      // Sort cold shards by load, merge lowest two
      coldShards.sort((a, b) => a.load - b.load)
      const [shard1, shard2] = coldShards

      if (shard1 && shard2) {
        decisions.push({
          action: {
            type: 'merge',
            sourceShardIds: [shard1.shardId, shard2.shardId],
            targetShardId: shard1.shardId,
          },
          reason: `Shards ${shard1.shardId} and ${shard2.shardId} are underutilized`,
          priority: 'low',
          estimatedImpact: {
            keysAffected: 0,
            estimatedDurationMs: 45000,
          },
        })
      }
    }

    return decisions
  }

  /**
   * Start a migration task
   */
  startMigration(
    sourceShardId: string,
    targetShardId: string,
    keys: string[]
  ): MigrationTask {
    const id = `migration-${Date.now()}-${Math.random().toString(36).slice(2)}`
    const task: MigrationTask = {
      id,
      sourceShardId,
      targetShardId,
      status: 'pending',
      keysTotal: keys.length,
      keysMigrated: 0,
    }
    this.migrations.set(id, task)
    return task
  }

  /**
   * Update migration progress
   */
  updateMigrationProgress(taskId: string, keysMigrated: number): void {
    const task = this.migrations.get(taskId)
    if (task) {
      task.keysMigrated = keysMigrated
      if (task.status === 'pending') {
        task.status = 'in_progress'
        task.startedAt = Date.now()
      }
    }
  }

  /**
   * Complete a migration task
   */
  completeMigration(taskId: string, error?: string): void {
    const task = this.migrations.get(taskId)
    if (task) {
      task.status = error ? 'failed' : 'completed'
      task.completedAt = Date.now()
      if (error) {
        task.error = error
      }
    }
  }

  /**
   * Get migration task
   */
  getMigration(taskId: string): MigrationTask | undefined {
    return this.migrations.get(taskId)
  }

  /**
   * Get all active migrations
   */
  getActiveMigrations(): MigrationTask[] {
    return Array.from(this.migrations.values()).filter(
      (t) => t.status === 'pending' || t.status === 'in_progress'
    )
  }

  /**
   * Record that rebalancing was performed
   */
  recordRebalance(): void {
    this.lastRebalanceTime = Date.now()
  }

  /**
   * Get time until next rebalancing is allowed
   */
  getCooldownRemaining(): number {
    const elapsed = Date.now() - this.lastRebalanceTime
    return Math.max(0, this.config.cooldownMs - elapsed)
  }

  /**
   * Reset the rebalancer state
   */
  reset(): void {
    this.registry.clear()
    this.migrations.clear()
    this.lastRebalanceTime = 0
  }
}

/**
 * Create a shard health monitor with optional configuration
 */
export function createShardHealthMonitor(
  config?: ShardHealthConfig
): ShardHealthMonitor {
  return new ShardHealthMonitor(config)
}

/**
 * Create a shard rebalancer with optional configuration
 */
export function createShardRebalancer(
  config?: ShardRebalancerConfig
): ShardRebalancer {
  return new ShardRebalancer(config)
}

// ============================================================================
// Health-Aware Router (do-8x8l)
// ============================================================================

/**
 * Configuration for health-aware routing
 */
export interface HealthAwareRouterConfig extends LoadBalancedRouterConfig {
  healthMonitor?: ShardHealthMonitor
  /** Skip unhealthy shards during routing */
  skipUnhealthyShards?: boolean
  /** Prefer shards with better health scores */
  preferHealthierShards?: boolean
  /** Health score weight in routing decision (0-1) */
  healthWeight?: number
}

/**
 * HealthAwareRouter - Routes to shards considering health status
 *
 * Extends LoadBalancedRouter with health-aware routing decisions.
 * Can skip unhealthy shards and prefer healthier alternatives.
 *
 * @example
 * ```typescript
 * const healthMonitor = new ShardHealthMonitor()
 * const router = new HealthAwareRouter({
 *   defaultShardCount: 16,
 *   healthMonitor,
 *   skipUnhealthyShards: true,
 *   preferHealthierShards: true,
 * })
 *
 * // Route will avoid unhealthy shards
 * const result = router.route({ namespace: 'acme', path: '/users' })
 * ```
 */
export class HealthAwareRouter extends LoadBalancedRouter {
  private healthMonitor: ShardHealthMonitor
  private healthConfig: HealthAwareRouterConfig

  constructor(config: Partial<HealthAwareRouterConfig> = {}) {
    super(config)
    this.healthMonitor = config.healthMonitor ?? new ShardHealthMonitor()
    this.healthConfig = {
      skipUnhealthyShards: config.skipUnhealthyShards ?? true,
      preferHealthierShards: config.preferHealthierShards ?? true,
      healthWeight: config.healthWeight ?? 0.3,
      ...config,
    }
  }

  /**
   * Get the health monitor
   */
  getHealthMonitor(): ShardHealthMonitor {
    return this.healthMonitor
  }

  /**
   * Override route to consider health
   */
  route(ctx: ShardContext): LoadBalancedShardResult {
    // Get base routing result
    const baseResult = super.route(ctx)

    // If not load balanced, we can't modify the result
    if (!baseResult.loadBalanced) {
      return baseResult
    }

    // Check if the selected shard is healthy
    if (
      this.healthConfig.skipUnhealthyShards &&
      !this.healthMonitor.isShardHealthy(baseResult.doName)
    ) {
      // Find an alternative healthy shard
      const shardCount = this.getShardCount(ctx.entityType)
      const separator = ':'
      const prefix = ctx.entityType
        ? `${ctx.namespace}${separator}${ctx.entityType}`
        : ctx.namespace

      // Build list of candidate shards
      const candidates: string[] = []
      for (let i = 0; i < shardCount; i++) {
        const candidateId = `${prefix}${separator}shard-${i}`
        if (
          candidateId !== baseResult.doName &&
          this.healthMonitor.isShardHealthy(candidateId)
        ) {
          candidates.push(candidateId)
        }
      }

      // Select healthiest candidate
      if (candidates.length > 0) {
        const healthiest = this.healthConfig.preferHealthierShards
          ? this.healthMonitor.getHealthiestShard(candidates)
          : candidates[0]

        if (healthiest) {
          // Extract shard index from name
          const match = healthiest.match(/shard-(\d+)$/)
          const shardIndex = match ? parseInt(match[1]!, 10) : 0

          return {
            ...baseResult,
            doName: healthiest,
            shardIndex,
          }
        }
      }
    }

    return baseResult
  }
}

/**
 * Create a health-aware router
 */
export function createHealthAwareRouter(
  config?: HealthAwareRouterConfig
): HealthAwareRouter {
  return new HealthAwareRouter(config)
}
