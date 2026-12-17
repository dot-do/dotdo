/**
 * Circuit Breaker Integration for External Integrations
 *
 * Provides circuit breaker protection for third-party integrations to prevent
 * cascading failures when external services become unavailable or slow.
 *
 * Features:
 * - Per-integration failure tracking
 * - Configurable thresholds per integration
 * - Half-open state for testing recovery
 * - Automatic circuit closure on recovery
 *
 * @module @dotdo/integrations/circuit-breaker
 */

import { CircuitBreaker, type CircuitBreakerConfig, type CircuitState, type CircuitStats } from '@dotdo/utils/circuit-breaker'
import { errorResult } from './registry.js'
import type {
  Integration,
  IntegrationConfig,
  IntegrationResult,
  IntegrationMethods,
} from './types'

export type { CircuitState, CircuitStats }
export type CircuitBreakerIntegrationConfig = Omit<CircuitBreakerConfig, 'name'>

/**
 * Default circuit breaker configuration for integrations
 */
export const DEFAULT_CIRCUIT_BREAKER_CONFIG: Required<CircuitBreakerIntegrationConfig> = {
  failureThreshold: 5,
  resetTimeoutMs: 30000,
  successThreshold: 3,
  timeoutMs: 10000,
  halfOpenRequestRatio: 0.1,
  onStateChange: () => {},
  onFailure: () => {},
  onSuccess: () => {},
}

// The breaker tracks rejected promises. Adapt retryable service failures
// without losing the original response or penalizing invalid requests.
class RetryableFailure extends Error {
  readonly result: IntegrationResult

  constructor(result: Extract<IntegrationResult, { success: false }>) {
    super(result.error.message)
    this.result = result
  }
}

function createProtectedMethods<TMethods extends IntegrationMethods>(circuit: CircuitBreaker, methods: TMethods): TMethods {
  const wrapped: IntegrationMethods = {}
  for (const [name, method] of Object.entries(methods)) {
    if (typeof method !== 'function') continue
    wrapped[name] = async (...args) => {
      const result = await circuit.execute(async () => {
        const response = await method.apply(methods, args)
        if (!response.success && response.error.retryable) throw new RetryableFailure(response)
        return response
      })
      if (result.success) return result.value
      if (result.error instanceof RetryableFailure) return result.error.result
      if (result.rejected) return errorResult('CIRCUIT_OPEN', 'Circuit breaker is open. Service may be unavailable.', undefined, true)
      return errorResult('INTEGRATION_ERROR', result.error.message, result.error, true)
    }
  }
  return wrapped as TMethods
}

/**
 * Circuit breaker protected integration wrapper
 *
 * Wraps an existing integration with circuit breaker protection for all methods.
 * Tracks failures per integration and opens circuit when threshold is reached.
 */
export class CircuitBreakerIntegration<
  TConfig extends IntegrationConfig = IntegrationConfig,
  TMethods extends IntegrationMethods = IntegrationMethods
> implements Integration<TConfig, TMethods> {
  private readonly circuit: CircuitBreaker
  private readonly wrappedIntegration: Integration<TConfig, TMethods>
  private readonly _methods: TMethods

  constructor(
    integration: Integration<TConfig, TMethods>,
    circuitConfig?: CircuitBreakerIntegrationConfig
  ) {
    this.wrappedIntegration = integration
    this.circuit = new CircuitBreaker({ ...DEFAULT_CIRCUIT_BREAKER_CONFIG, ...circuitConfig, name: integration.name })
    this._methods = createProtectedMethods(this.circuit, integration.methods)
  }

  // Delegate readonly properties
  get name(): string {
    return this.wrappedIntegration.name
  }

  get version(): string {
    return this.wrappedIntegration.version
  }

  get metadata() {
    return this.wrappedIntegration.metadata
  }

  get status() {
    return this.wrappedIntegration.status
  }

  get methods(): TMethods {
    return this._methods
  }

  // Delegate lifecycle methods
  async init(config: TConfig): Promise<void> {
    return this.wrappedIntegration.init(config)
  }

  async shutdown(): Promise<void> {
    return this.wrappedIntegration.shutdown?.()
  }

  async healthCheck(): Promise<boolean> {
    // Check circuit state first
    if (!this.circuit.isAllowingRequests()) {
      return false
    }
    return this.wrappedIntegration.healthCheck?.() ?? true
  }

  // Delegate event methods
  async handleWebhook(request: Request): Promise<Response> {
    if (this.wrappedIntegration.handleWebhook) {
      return this.wrappedIntegration.handleWebhook(request)
    }
    return new Response('Webhooks not supported', { status: 501 })
  }

  onEvent(handler: Parameters<NonNullable<Integration['onEvent']>>[0]): void {
    this.wrappedIntegration.onEvent?.(handler)
  }

  // Circuit breaker specific methods
  /**
   * Get the current circuit state
   */
  getCircuitState(): CircuitState {
    return this.circuit.getState()
  }

  /**
   * Get circuit breaker statistics
   */
  getCircuitStats(): CircuitStats {
    return this.circuit.getStats()
  }

  /**
   * Check if the circuit is allowing requests
   */
  isCircuitAllowingRequests(): boolean {
    return this.circuit.isAllowingRequests()
  }

  /**
   * Force the circuit to open (useful for maintenance or known outages)
   */
  forceCircuitOpen(): void {
    this.circuit.forceOpen()
  }

  /**
   * Force the circuit to close (useful for testing or manual recovery)
   */
  forceCircuitClose(): void {
    this.circuit.forceClose()
  }

  /**
   * Reset the circuit breaker to initial state
   */
  resetCircuit(): void {
    this.circuit.reset()
  }

  /**
   * Get the underlying integration (without circuit breaker)
   */
  getUnwrappedIntegration(): Integration<TConfig, TMethods> {
    return this.wrappedIntegration
  }
}

/**
 * Registry for managing circuit breakers across multiple integrations
 */
export class IntegrationCircuitBreakerRegistry {
  private readonly wrappedIntegrations: Map<string, CircuitBreakerIntegration> = new Map()
  private readonly defaultConfig: CircuitBreakerIntegrationConfig

  constructor(defaultConfig?: CircuitBreakerIntegrationConfig) {
    this.defaultConfig = { ...defaultConfig }
  }

  /**
   * Wrap an integration with circuit breaker protection
   */
  wrap<TConfig extends IntegrationConfig, TMethods extends IntegrationMethods>(
    integration: Integration<TConfig, TMethods>,
    config?: CircuitBreakerIntegrationConfig
  ): CircuitBreakerIntegration<TConfig, TMethods> {
    const mergedConfig = { ...this.defaultConfig, ...config }
    const wrapped = new CircuitBreakerIntegration(integration, mergedConfig)
    this.wrappedIntegrations.set(integration.name, wrapped as CircuitBreakerIntegration)
    return wrapped
  }

  /**
   * Get a wrapped integration by name
   */
  get(name: string): CircuitBreakerIntegration | undefined {
    return this.wrappedIntegrations.get(name)
  }

  /**
   * Check if an integration is wrapped
   */
  has(name: string): boolean {
    return this.wrappedIntegrations.has(name)
  }

  /**
   * Remove a wrapped integration
   */
  remove(name: string): boolean {
    return this.wrappedIntegrations.delete(name)
  }

  /**
   * Get all wrapped integration names
   */
  getNames(): string[] {
    return Array.from(this.wrappedIntegrations.keys())
  }

  /**
   * Get all circuit stats for all wrapped integrations
   */
  getAllCircuitStats(): Record<string, CircuitStats> {
    return Object.fromEntries(Array.from(this.wrappedIntegrations, ([name, wrapped]) => [name, wrapped.getCircuitStats()]))
  }

  /**
   * Get wrapped integrations by circuit state
   */
  getByCircuitState(state: CircuitState): CircuitBreakerIntegration[] {
    return Array.from(this.wrappedIntegrations.values()).filter(
      (wrapped) => wrapped.getCircuitState() === state
    )
  }

  /**
   * Get integrations with open circuits (unhealthy)
   */
  getUnhealthyIntegrations(): CircuitBreakerIntegration[] {
    return this.getByCircuitState('open')
  }

  /**
   * Get integrations in half-open state (recovering)
   */
  getRecoveringIntegrations(): CircuitBreakerIntegration[] {
    return this.getByCircuitState('half_open')
  }

  /**
   * Get integrations with closed circuits (healthy)
   */
  getHealthyIntegrations(): CircuitBreakerIntegration[] {
    return this.getByCircuitState('closed')
  }

  /**
   * Reset all circuit breakers
   */
  resetAll(): void {
    for (const wrapped of this.wrappedIntegrations.values()) {
      wrapped.resetCircuit()
    }
  }

  /**
   * Clear all wrapped integrations
   */
  clear(): void {
    this.wrappedIntegrations.clear()
  }

  /**
   * Get summary of circuit breaker health
   */
  getHealthSummary(): {
    total: number
    healthy: number
    unhealthy: number
    recovering: number
  } {
    const healthy = this.getHealthyIntegrations().length
    const unhealthy = this.getUnhealthyIntegrations().length
    const recovering = this.getRecoveringIntegrations().length
    return {
      total: this.wrappedIntegrations.size,
      healthy,
      unhealthy,
      recovering,
    }
  }
}

/**
 * Factory function to create a circuit breaker protected integration
 */
export function createCircuitBreakerIntegration<
  TConfig extends IntegrationConfig,
  TMethods extends IntegrationMethods
>(
  integration: Integration<TConfig, TMethods>,
  config?: CircuitBreakerIntegrationConfig
): CircuitBreakerIntegration<TConfig, TMethods> {
  return new CircuitBreakerIntegration(integration, config)
}

/**
 * Factory function to create an integration circuit breaker registry
 */
export function createIntegrationCircuitBreakerRegistry(
  defaultConfig?: CircuitBreakerIntegrationConfig
): IntegrationCircuitBreakerRegistry {
  return new IntegrationCircuitBreakerRegistry(defaultConfig)
}
