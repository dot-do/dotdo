/**
 * @dotdo/ai - AI Routing Layer
 *
 * Provides a comprehensive AI interface with template literals, multi-provider routing,
 * and intelligent fallback handling. Base for functions.do managed service.
 *
 * ## Key Features
 *
 * - **Template Literals**: Simple `ai\`...\`` syntax for AI calls
 * - **AIPromise**: Extended Promise with metadata and streaming support
 * - **Multi-Provider Routing**: Automatic fallback across OpenAI, Anthropic, Google, Cloudflare
 * - **Usage Tracking**: Cost and token tracking with budget limits
 * - **Request Scoping**: Isolated contexts for multi-tenant environments
 * - **Caching**: Content-addressable caching for embeddings and generations
 *
 * @example
 * ```typescript
 * import { ai, Router, createRequestContext } from '@dotdo/ai'
 *
 * // Simple template literal
 * const response = await ai`Summarize: ${article}`
 *
 * // With model selection
 * const creative = await ai`Write a poem about ${topic}`
 *   .model('claude-sonnet-4-20250514')
 *   .temperature(0.9)
 *
 * // Multi-provider routing
 * const router = new Router({
 *   providers: [
 *     { provider: 'anthropic', apiKey: env.ANTHROPIC_KEY },
 *     { provider: 'openai', apiKey: env.OPENAI_KEY }
 *   ],
 *   fallback: ['anthropic', 'openai']
 * })
 *
 * // Request-scoped context
 * const ctx = createRequestContext()
 * ctx.tracker.setBudgetLimit(1.00) // $1 limit
 * ```
 *
 * @module @dotdo/ai
 */

// ============================================================================
// Re-export from ai-functions (primitives) when available
// Currently these are stubbed to maintain backward compatibility
// until the primitives submodule build is fixed
// ============================================================================

// Note: ai-functions exports are commented out until primitives build is fixed
// Once fixed, uncomment and remove duplicates from local modules:
// export * from 'ai-functions'

// ============================================================================
// Local implementations (will be deprecated once ai-functions is integrated)
// These provide the current dotdo-specific AI functionality
// ============================================================================

// dotdo template literal interface
export * from './template'

// dotdo AIPromise wrapper with $meta tracking
// Explicitly export AIPromise types for clarity
// (Also re-exported from ai-functions when primitives build is fixed)
export type { AIPromise, AIMeta } from "./promise"
export { createAIPromise } from "./promise"

// Stream utilities for dotdo
export * from './stream'

// Export centralized types (single source of truth)
export type {
  Provider,
  ProviderConfig,
  Capability,
  LoadBalancingStrategy,
  BackoffConfig,
  CircuitBreakerConfig,
  FallbackEntry,
  FallbackChainConfig,
  FallbackConfig
} from './types'

// Export from providers (includes router exports)
export {
  providers,
  configureProviders,
  // From providers/index.ts via providers.ts
  model,
  embeddingModel,
  configureAIProviders,
  clearProviderCache,
  resetConfig,
  type ProviderId,
  type AIProvider,
  type AIProviderConfig,
} from './providers'

// Export router items that don't conflict with providers
export {
  Router,
  type ModelInfo,
  type RouterConfig,
  type ExecuteOptions,
  type ExecuteResult,
} from './router'

// Export tracking items that don't conflict with providers (Provider exported above)
export {
  UsageTracker,
  BudgetExceededError,
  globalTracker,
  countTokens,
  estimateCost,
  calculateCost,
  type ModelConfig,
  type UsageRecord,
  type UsageStats,
  type UsageReport,
  type ReportFilter,
} from './tracking'

// Export tokens module items that don't conflict with tracking
export {
  countMessageTokens,
  getModelPricing,
  preloadEncoders,
  clearEncoderCache,
  type ModelPricing,
  type Tiktoken,
} from './tokens'

// Export ai-core items that don't conflict (Provider, ProviderConfig exported above)
export {
  // Types
  type JSONSchema,
  type AIFunctionDefinition,
  type AIFunctionCall,
  type AIGenerateOptions,
  type AIGenerateResult,
  type SimpleSchema,
  type GenerateTextOptions,
  type GenerateTextResult,
  type GenerateObjectOptions,
  type GenerateObjectResult,
  type StreamTextOptions,
  type StreamTextResult,
  type EmbedTextOptions,
  type ToolDefinition,
  type Tool,
  type CompletionOptions,
  type ChatMessage,
  type ChatOptions,
  // Functions
  configureProvider,
  getProvider,
  clearProviders,
  generateText,
  generateObject,
  streamText,
  embedText,
  createTool,
  complete,
  chat,
} from './ai-core'

// Export request-scoped context for proper isolation
// Use these instead of globalTracker to avoid state leakage between requests
export {
  createRequestContext,
  runWithContext,
  getCurrentContext,
  getOrCreateContext,
  type RequestContext,
} from './context'

// ============================================================================
// Export primitives DSL from ai-functions (do-8wsa.6)
// These provide convenient template literal syntax for common AI operations
// ============================================================================

export {
  list,
  extract,
  is,
  research,
} from 'ai-functions'

// ============================================================================
// Export batching utilities from ai-functions (primitives)
// These provide automatic batch processing for AI operations
// ============================================================================

export {
  BatchQueue,
  BatchMapPromise,
  createBatch,
  createBatchMap,
  deferToBatch,
  getBatchAdapter,
  registerBatchAdapter,
  isBatchMode,
  isBatchMapPromise,
  withBatchQueue,
  BATCH_MODE_SYMBOL,
  BATCH_MAP_SYMBOL,
  type BatchQueueMode,
  type BatchProvider,
  type BatchStatus,
  type BatchItem,
  type BatchJob,
  type BatchResult,
  type BatchSubmitResult,
  type BatchAdapter,
  type BatchQueueOptions,
  type DeferredOptions,
  type CapturedOperation,
  type BatchMapOptions,
} from 'ai-functions'

// ============================================================================
// Re-export from ai-providers (primitives submodule)
// These provide unified AI provider registry with Cloudflare AI Gateway support
// ============================================================================

// Registry functions for unified provider access
export {
  createRegistry,
  getRegistry,
  configureRegistry,
  DIRECT_PROVIDERS,
  type DirectProvider,
  type ProviderConfig as AIProvidersConfig,
} from 'ai-providers'

// llm.do WebSocket transport for persistent connections
export {
  LLM,
  getLLM,
  createLLMFetch,
  type LLMConfig,
  type UniversalRequest,
  type UniversalCreated,
  type UniversalStream,
  type UniversalDone,
  type UniversalError,
  type GatewayMessage,
} from 'ai-providers'

// Re-export AI SDK types from ai-providers for convenience
// Note: 'Provider' from ai-providers is re-exported as 'AISDKProvider' to avoid
// conflict with local 'AIProvider' type from ./providers
export type { Provider as AISDKProvider } from 'ai-providers'

// ============================================================================
// Export caching utilities from ai-functions (do-8wsa.5)
// Provides content-addressable caching for embeddings and generations
// with TTL support and LRU eviction
// ============================================================================
// NOTE: Exported from primitives package due to ai-functions package
// import issues (blocked by do-8wsa.1 - ai-providers/cloudflare import resolution)
//
// Once do-8wsa.1 is fixed, these can be imported directly from 'ai-functions'

export {
  // Core cache storage abstraction
  type CacheStorage,
  type CacheEntry,
  type CacheOptions,
  type CacheStats,

  // Memory cache implementation with TTL and LRU eviction
  MemoryCache,
  type MemoryCacheOptions,

  // Specialized caches for different use cases
  EmbeddingCache,
  type EmbeddingCacheOptions,
  type BatchEmbeddingResult,

  GenerationCache,
  type GenerationParams,
  type GenerationCacheGetOptions,

  // Cache wrapper utility for any async function
  withCache,
  type WithCacheOptions,
  type CachedFunction,

  // Key generation utilities for cache keys
  hashKey,
  createCacheKey,
  type CacheKeyType,
} from '../primitives/packages/ai-functions/dist/cache.js'
