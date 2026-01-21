// @dotdo/ai - AI Routing Layer
// Template literals, AIPromise, multi-provider routing
// Base for functions.do managed service

export * from './template'
export * from './promise'
export * from './providers'
export * from './router'
export * from './stream'
export * from './tracking'

// Export fallback chain module
export {
  FallbackError,
  ProviderFallback,
  createFallback,
  resetGlobalHealthState,
  getGlobalHealthState,
  type ProviderFallbackConfig,
  type FallbackResult,
} from './fallback'

// Export fallback-related types from centralized types
export type {
  BackoffConfig,
  CircuitBreakerConfig,
  FallbackEntry,
  FallbackChainConfig,
  FallbackConfig,
  ProviderFailureDetail,
  FallbackChainSummary,
} from './types'

// Export tokens module items that don't conflict with tracking
export {
  countMessageTokens,
  getModelPricing,
  preloadEncoders,
  clearEncoderCache,
  type ModelPricing,
  type Tiktoken,
} from './tokens'
export * from './ai-core'
