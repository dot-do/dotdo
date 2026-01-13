/**
 * Streaming Pipeline - Continuous aggregation with WindowManager integration
 *
 * Provides:
 * - Continuous aggregation over streaming data
 * - Window-based grouping (tumbling, sliding, session, global)
 * - Watermark handling for event-time processing
 * - Late data side outputs
 * - Incremental results with delta tracking
 * - Stateful accumulator checkpointing
 */

import {
  WindowManager,
  WindowAssigner,
  Window,
  Trigger,
  TriggerResult,
  EventTimeTrigger,
  CountTrigger,
  ProcessingTimeTrigger,
  PurgingTrigger,
  Duration,
  minutes,
  seconds,
  hours,
} from '../window-manager'
import { createMatchStage, MatchPredicate } from './stages/match'
import { createProjectStage, ProjectSpec } from './stages/project'
import type { Accumulator } from './stages/group'
import {
  BloomFilter,
  TimeWindowedBloomFilter,
  type BloomFilterState,
} from '../bloom-filter'

// Re-export for convenience
export { WindowManager, EventTimeTrigger, CountTrigger, ProcessingTimeTrigger, PurgingTrigger, minutes, seconds, hours }
export type { Window, Trigger, TriggerResult }

// ============================================================================
// Types
// ============================================================================

/**
 * Aggregation specification (MongoDB-style)
 */
export type AggregationSpec = {
  [key: string]: Accumulator | { $windowStart: boolean } | { $windowEnd: boolean }
}

/**
 * Late data handling strategy
 */
export interface LateDataStrategy<T> {
  type: 'drop' | 'sideOutput' | 'custom'
  handler?: (event: T, window: Window, context: StreamingContext) => 'drop' | 'retain'
}

/**
 * Deduplication mode
 */
export type DeduplicationMode = 'exact' | 'bloom' | 'hybrid'

/**
 * Deduplication configuration
 */
export interface DeduplicationConfig<T> {
  enabled: boolean
  keyExtractor: (event: T) => string
  /** Dedup mode: 'exact' (Set), 'bloom' (Bloom filter), 'hybrid' (auto-switch) */
  mode?: DeduplicationMode
  /** Expected items for bloom filter sizing (default: 10000) */
  expectedItems?: number
  /** Target false positive rate for bloom filter (default: 0.01) */
  falsePositiveRate?: number
  /** Memory limit in bytes (for bounded dedup) */
  memoryLimit?: number
  /** Window duration for time-based dedup (auto-evicts old entries) */
  windowDuration?: number
  /** Threshold to switch from exact to approximate in hybrid mode (default: 10000) */
  exactThreshold?: number
}

/**
 * Checkpointing configuration
 */
export interface CheckpointingConfig {
  enabled: boolean
  interval: Duration
}

/**
 * Streaming pipeline options
 */
export interface StreamingPipelineOptions<T> {
  windowAssigner: WindowAssigner<T>
  trigger: Trigger<T>
  allowedLateness?: Duration
  lateDataStrategy?: LateDataStrategy<T>
  deduplication?: DeduplicationConfig<T>
  checkpointing?: CheckpointingConfig
  emitDeltas?: boolean
}

/**
 * Windowed aggregation result
 */
export interface WindowedAggregation<T> {
  window: Window
  key: unknown
  aggregations: Record<string, unknown>
}

/**
 * Incremental result emitted on trigger
 */
export interface IncrementalResult<T> {
  window: Window
  aggregations: Map<unknown, Record<string, unknown>>
  delta?: {
    [key: string]: unknown
  }
  isRetraction?: boolean
}

/**
 * Late data output
 */
export interface LateDataOutput<T> {
  event: T
  window: Window
}

/**
 * Checkpoint state for recovery
 */
export interface CheckpointState {
  watermark: number
  windowStates: Array<{
    windowKey: string
    window: Window
    elements: unknown[]
    accumulatorStates: Record<string, unknown>
    /** Bloom filter state for this window (if using bloom dedup) */
    bloomFilterState?: BloomFilterState
    /** Exact dedup keys for this window (if using exact dedup) */
    dedupKeys?: string[]
  }>
  accumulatorStates: Record<string, unknown>
  /** Global bloom filter state (for global dedup mode) */
  globalBloomFilter?: BloomFilterState
  /** Dedup mode at checkpoint time */
  dedupMode?: 'exact' | 'bloom' | 'hybrid'
}

/**
 * Streaming context provided to handlers
 */
export interface StreamingContext {
  watermark: number
  processingTime: number
}

/**
 * Memory usage estimate
 * Extends Number to allow numeric comparisons while also having properties
 */
export interface MemoryEstimate extends Number {
  windowState: number
  accumulatorState: number
  total: number
}

/**
 * Streaming pipeline interface
 */
export interface StreamingPipeline<T> {
  isStreaming: boolean
  windowType: 'tumbling' | 'sliding' | 'session' | 'global'
  windowSize?: Duration
  windowSlide?: Duration

  // Configuration methods
  groupBy(field: string | string[]): StreamingPipeline<T>
  withKeyExtractor(fn: (event: T) => string): StreamingPipeline<T>
  aggregate(spec: AggregationSpec): StreamingPipeline<T>
  match(predicate: MatchPredicate<T>): StreamingPipeline<T>
  project(spec: ProjectSpec<unknown>): StreamingPipeline<T>

  // Event processing
  process(event: T): void
  advanceWatermark(timestamp: number): void
  getCurrentWatermark(): number

  // Result handling
  onResult(callback: (result: IncrementalResult<T>) => void): void
  onLateData(callback: (event: T, window: Window) => void): StreamingPipeline<T>

  // Checkpointing
  createCheckpoint(): CheckpointState
  restoreFromCheckpoint(state: CheckpointState): void

  // Resource management
  dispose(): void
  getActiveWindowCount(): number
  estimateMemoryUsage(): MemoryEstimate
}

// ============================================================================
// Accumulator State Management
// ============================================================================

interface AccumulatorState {
  type: string
  value: unknown
  count?: number
  values?: unknown[]
  set?: Set<string>
}

function initAccumulatorState(spec: Accumulator): AccumulatorState {
  if ('$sum' in spec) return { type: '$sum', value: 0 }
  if ('$count' in spec) return { type: '$count', value: 0 }
  if ('$avg' in spec) return { type: '$avg', value: 0, count: 0 }
  if ('$min' in spec) return { type: '$min', value: undefined }
  if ('$max' in spec) return { type: '$max', value: undefined }
  if ('$first' in spec) return { type: '$first', value: undefined }
  if ('$last' in spec) return { type: '$last', value: undefined }
  if ('$push' in spec) return { type: '$push', value: [], values: [] }
  if ('$addToSet' in spec) return { type: '$addToSet', value: [], values: [], set: new Set() }
  if ('$windowStart' in spec) return { type: '$windowStart', value: 0 }
  if ('$windowEnd' in spec) return { type: '$windowEnd', value: 0 }
  return { type: 'unknown', value: null }
}

function getFieldValue(obj: unknown, field: string): unknown {
  if (obj === null || obj === undefined) return undefined
  const path = field.startsWith('$') ? field.slice(1) : field
  const parts = path.split('.')
  let current: unknown = obj
  for (const part of parts) {
    if (current === null || current === undefined) return undefined
    if (typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[part]
  }
  return current
}

function evaluateExpression(expr: unknown, doc: unknown): unknown {
  if (typeof expr === 'string' && expr.startsWith('$')) {
    return getFieldValue(doc, expr)
  }
  if (typeof expr !== 'object' || expr === null) return expr

  const exprObj = expr as Record<string, unknown>

  if (exprObj.$cond) {
    const cond = exprObj.$cond as unknown[]
    if (Array.isArray(cond)) {
      const [condition, thenVal, elseVal] = cond
      const condResult = evaluateCondition(condition, doc)
      const result = condResult ? thenVal : elseVal
      // Recursively evaluate the result if it's a field reference or expression
      return evaluateExpression(result, doc)
    }
  }

  if (exprObj.$sum) return evaluateExpression(exprObj.$sum, doc)

  if (exprObj.$subtract) {
    const [a, b] = exprObj.$subtract as unknown[]
    const valA = evaluateExpression(a, doc)
    const valB = evaluateExpression(b, doc)
    return (typeof valA === 'number' ? valA : 0) - (typeof valB === 'number' ? valB : 0)
  }

  return expr
}

function evaluateCondition(condition: unknown, doc: unknown): boolean {
  if (typeof condition !== 'object' || condition === null) return Boolean(condition)

  const condObj = condition as Record<string, unknown>

  if (condObj.$eq) {
    const [a, b] = (condObj.$eq as unknown[]).map((v) =>
      typeof v === 'string' && v.startsWith('$') ? getFieldValue(doc, v) : v
    )
    return a === b
  }

  return false
}

function updateAccumulatorState(
  state: AccumulatorState,
  spec: Accumulator,
  event: unknown,
  window?: Window
): void {
  switch (state.type) {
    case '$sum': {
      const specSum = (spec as { $sum: unknown }).$sum
      let addValue: number
      if (typeof specSum === 'number') {
        addValue = specSum
      } else if (typeof specSum === 'string') {
        const val = getFieldValue(event, specSum)
        addValue = typeof val === 'number' ? val : 0
      } else {
        const val = evaluateExpression(specSum, event)
        addValue = typeof val === 'number' ? val : 0
      }
      state.value = (state.value as number) + addValue
      break
    }

    case '$count':
      state.value = (state.value as number) + 1
      break

    case '$avg': {
      const specAvg = (spec as { $avg: string }).$avg
      const val = getFieldValue(event, specAvg)
      if (val !== null && val !== undefined && typeof val === 'number') {
        state.value = (state.value as number) + val
        state.count = (state.count || 0) + 1
      }
      break
    }

    case '$min': {
      const specMin = (spec as { $min: string }).$min
      const val = getFieldValue(event, specMin)
      if (val !== null && val !== undefined) {
        if (state.value === undefined || (val as number) < (state.value as number)) {
          state.value = val
        }
      }
      break
    }

    case '$max': {
      const specMax = (spec as { $max: string }).$max
      const val = getFieldValue(event, specMax)
      if (val !== null && val !== undefined) {
        if (state.value === undefined || (val as number) > (state.value as number)) {
          state.value = val
        }
      }
      break
    }

    case '$first': {
      if (state.value === undefined) {
        const specFirst = (spec as { $first: string }).$first
        state.value = getFieldValue(event, specFirst)
      }
      break
    }

    case '$last': {
      const specLast = (spec as { $last: string }).$last
      state.value = getFieldValue(event, specLast)
      break
    }

    case '$push': {
      const specPush = (spec as { $push: string }).$push
      const val = getFieldValue(event, specPush)
      ;(state.values as unknown[]).push(val)
      state.value = state.values
      break
    }

    case '$addToSet': {
      const specAddToSet = (spec as { $addToSet: string }).$addToSet
      const val = getFieldValue(event, specAddToSet)
      const key = JSON.stringify(val)
      if (!state.set!.has(key)) {
        state.set!.add(key)
        ;(state.values as unknown[]).push(val)
        state.value = state.values
      }
      break
    }

    case '$windowStart':
      if (window) state.value = window.start
      break

    case '$windowEnd':
      if (window) state.value = window.end
      break
  }
}

function finalizeAccumulatorState(state: AccumulatorState): unknown {
  if (state.type === '$avg') {
    if (!state.count || state.count === 0) return null
    return (state.value as number) / state.count
  }
  return state.value
}

// ============================================================================
// Streaming Pipeline Implementation
// ============================================================================

class StreamingPipelineImpl<T> implements StreamingPipeline<T> {
  public readonly isStreaming = true
  public readonly windowType: 'tumbling' | 'sliding' | 'session' | 'global'
  public readonly windowSize?: Duration
  public readonly windowSlide?: Duration

  private windowManager: WindowManager<T>
  private options: StreamingPipelineOptions<T>
  private groupByFields: string[] = []
  private keyExtractor?: (event: T) => string
  private aggregationSpec?: AggregationSpec
  private matchPredicate?: MatchPredicate<T>
  private projectSpec?: ProjectSpec<unknown>
  private resultCallback?: (result: IncrementalResult<T>) => void
  private lateDataCallback?: (event: T, window: Window) => void

  // Per-window state
  private windowAccumulators = new Map<string, Map<string, Map<string, AccumulatorState>>>()
  private deduplicationKeys = new Map<string, Set<string>>()
  private lastEmittedValues = new Map<string, Map<string, Record<string, unknown>>>()

  // Bloom filter based dedup (for O(1) memory efficiency)
  private windowBloomFilters = new Map<string, BloomFilter>()
  private globalBloomFilter?: BloomFilter
  private timeWindowedBloomFilter?: TimeWindowedBloomFilter

  // Dedup state tracking
  private dedupMode: 'exact' | 'bloom' | 'hybrid' = 'bloom'
  private dedupItemCount = new Map<string, number>()

  // Processing time trigger interval
  private processingTimeInterval?: ReturnType<typeof setInterval>

  constructor(options: StreamingPipelineOptions<T>) {
    this.options = options
    this.windowManager = new WindowManager(options.windowAssigner)
    this.windowManager.withTrigger(options.trigger)

    if (options.allowedLateness) {
      this.windowManager.allowLateness(options.allowedLateness)
    }

    // Set window type and size
    this.windowType = options.windowAssigner.type as 'tumbling' | 'sliding' | 'session' | 'global'
    this.windowSize = options.windowAssigner.size
    this.windowSlide = options.windowAssigner.slide

    // Set up trigger callback
    this.windowManager.onTrigger((window, elements) => {
      this.emitWindowResults(window, elements)
    })

    // Handle late data
    this.windowManager.sideOutputLate((element, window) => {
      if (options.allowedLateness) {
        // Within allowed lateness - add to accumulator and re-emit
        if (window) {
          this.processEventInWindow(element, window)
          this.emitWindowResults(window, [element])
        }
      } else if (this.lateDataCallback && window) {
        this.lateDataCallback(element, window)
      } else if (options.lateDataStrategy?.type === 'custom' && options.lateDataStrategy.handler) {
        const context: StreamingContext = {
          watermark: this.getCurrentWatermark(),
          processingTime: Date.now(),
        }
        if (window) {
          const action = options.lateDataStrategy.handler(element, window, context)
          // Handle action if needed
        }
      }
    })

    // Set up processing time trigger if needed
    if (options.trigger instanceof ProcessingTimeTrigger) {
      ;(options.trigger as ProcessingTimeTrigger<T>).setCallback(() => {
        this.fireAllWindows()
      })
    }

    // Initialize dedup mode and bloom filters
    this.initializeDedup()
  }

  /**
   * Initialize deduplication based on configuration.
   * Default to bloom mode for O(1) memory efficiency.
   */
  private initializeDedup(): void {
    const dedupConfig = this.options.deduplication
    if (!dedupConfig?.enabled) return

    // Determine mode: explicit > default to bloom
    const mode = dedupConfig.mode || 'bloom'
    this.dedupMode = mode

    // For bloom or hybrid mode, set up bloom filter
    if (mode === 'bloom' || mode === 'hybrid') {
      // Default to 100k expected items for reasonable sizing
      // Users should configure this based on their workload
      const expectedItems = dedupConfig.expectedItems || 100000
      const falsePositiveRate = dedupConfig.falsePositiveRate || 0.01

      // If window duration is specified, use time-windowed bloom filter
      if (dedupConfig.windowDuration) {
        this.timeWindowedBloomFilter = new TimeWindowedBloomFilter({
          windowDurationMs: dedupConfig.windowDuration,
          expectedItemsPerWindow: expectedItems,
          falsePositiveRate,
        })
      } else if (this.windowType === 'global') {
        // For global windows, use a single bloom filter
        this.globalBloomFilter = new BloomFilter({
          expectedItems,
          falsePositiveRate,
        })
      }
      // For non-global windows, bloom filters are created per-window
    }
  }

  groupBy(field: string | string[]): StreamingPipeline<T> {
    this.groupByFields = Array.isArray(field) ? field : [field]
    return this
  }

  withKeyExtractor(fn: (event: T) => string): StreamingPipeline<T> {
    this.keyExtractor = fn
    this.windowManager.withKeyExtractor(fn)
    return this
  }

  aggregate(spec: AggregationSpec): StreamingPipeline<T> {
    this.aggregationSpec = spec
    return this
  }

  match(predicate: MatchPredicate<T>): StreamingPipeline<T> {
    this.matchPredicate = predicate
    return this
  }

  project(spec: ProjectSpec<unknown>): StreamingPipeline<T> {
    this.projectSpec = spec
    return this
  }

  process(event: T): void {
    // Apply match filter
    if (this.matchPredicate) {
      const matchStage = createMatchStage<T>(this.matchPredicate)
      const filtered = matchStage.process([event])
      if (filtered.length === 0) return
    }

    // Get timestamp from event
    const timestamp = (event as { timestamp?: number }).timestamp || Date.now()

    // Check for late data
    const currentWatermark = this.getCurrentWatermark()
    if (timestamp < currentWatermark && this.windowType !== 'global') {
      const windows = this.windowManager.assign(event, timestamp)
      for (const window of windows) {
        // Check if window is still accepting late data
        const allowedLatenessMs = this.options.allowedLateness?.toMillis() || 0
        if (window.end <= currentWatermark - allowedLatenessMs) {
          // Too late
          if (this.lateDataCallback) {
            this.lateDataCallback(event, window)
          } else if (this.options.lateDataStrategy?.type === 'custom' && this.options.lateDataStrategy.handler) {
            const context: StreamingContext = {
              watermark: currentWatermark,
              processingTime: Date.now(),
            }
            this.options.lateDataStrategy.handler(event, window, context)
          }
          return
        }
      }
    }

    // First, update accumulators for the window BEFORE triggering
    // This ensures that when triggers fire, the data is already accumulated
    const windows = this.windowManager.assign(event, timestamp)
    for (const window of windows) {
      this.processEventInWindow(event, window)
    }

    // Then process through window manager (which may fire triggers)
    this.windowManager.process(event, timestamp)
  }

  private processEventInWindow(event: T, window: Window): void {
    const windowKey = this.getWindowKey(window)

    // For session windows, merge any overlapping accumulators
    if (this.windowType === 'session') {
      this.mergeSessionAccumulators(window)
    }

    // Apply deduplication if enabled using O(1) bloom filter
    if (this.options.deduplication?.enabled) {
      const dedupKey = this.options.deduplication.keyExtractor(event)
      const timestamp = (event as { timestamp?: number }).timestamp || Date.now()

      if (this.isDuplicate(dedupKey, windowKey, timestamp)) {
        return
      }
      this.markAsSeen(dedupKey, windowKey, timestamp)
    }

    // Get group key
    const groupKey = this.getGroupKey(event)

    // Initialize accumulators for this window/group
    if (!this.windowAccumulators.has(windowKey)) {
      this.windowAccumulators.set(windowKey, new Map())
    }
    const windowAccs = this.windowAccumulators.get(windowKey)!

    if (!windowAccs.has(groupKey)) {
      windowAccs.set(groupKey, new Map())
      // Initialize accumulators
      if (this.aggregationSpec) {
        for (const [field, spec] of Object.entries(this.aggregationSpec)) {
          windowAccs.get(groupKey)!.set(field, initAccumulatorState(spec as Accumulator))
        }
      }
    }

    // Update accumulators
    const groupAccs = windowAccs.get(groupKey)!
    if (this.aggregationSpec) {
      for (const [field, spec] of Object.entries(this.aggregationSpec)) {
        const state = groupAccs.get(field)!
        updateAccumulatorState(state, spec as Accumulator, event, window)
      }
    }
  }

  /**
   * Merge accumulators from overlapping session windows into the new merged window
   */
  private mergeSessionAccumulators(mergedWindow: Window): void {
    const mergedWindowKey = this.getWindowKey(mergedWindow)
    const gapMs = this.options.windowAssigner.gap?.toMillis() || 0

    // Find all accumulators that should be merged into this window
    const keysToMerge: string[] = []

    for (const [existingKey, _] of this.windowAccumulators) {
      if (existingKey === mergedWindowKey) continue

      // Parse window from key using '|' separator
      const existingWindow = this.parseWindowKey(existingKey)
      const existingStart = existingWindow.start
      const existingEnd = existingWindow.end
      const existingSessionKey = existingWindow.key || ''

      // Check if windows should merge (overlap or within gap)
      const shouldMerge =
        // Check key matches (if present)
        (mergedWindow.key === undefined || existingSessionKey === '' || existingSessionKey === (mergedWindow.key || '')) &&
        // Check overlap or adjacency
        (
          (mergedWindow.start <= existingEnd && mergedWindow.end >= existingStart) ||
          Math.abs(mergedWindow.start - existingEnd) <= gapMs ||
          Math.abs(existingStart - mergedWindow.end) <= gapMs
        )

      if (shouldMerge) {
        keysToMerge.push(existingKey)
      }
    }

    if (keysToMerge.length === 0) return

    // Initialize merged window accumulators if needed
    if (!this.windowAccumulators.has(mergedWindowKey)) {
      this.windowAccumulators.set(mergedWindowKey, new Map())
    }
    const mergedAccs = this.windowAccumulators.get(mergedWindowKey)!

    // Merge accumulators from old windows
    for (const oldKey of keysToMerge) {
      const oldAccs = this.windowAccumulators.get(oldKey)!

      for (const [groupKey, groupAccStates] of oldAccs) {
        if (!mergedAccs.has(groupKey)) {
          mergedAccs.set(groupKey, new Map())
          // Copy the accumulator states
          for (const [field, state] of groupAccStates) {
            mergedAccs.get(groupKey)!.set(field, { ...state })
          }
        } else {
          // Merge accumulator states
          const targetGroupAccs = mergedAccs.get(groupKey)!
          for (const [field, sourceState] of groupAccStates) {
            const targetState = targetGroupAccs.get(field)
            if (targetState) {
              this.mergeAccumulatorStates(targetState, sourceState)
            }
          }
        }
      }

      // Delete old accumulator
      this.windowAccumulators.delete(oldKey)
      this.deduplicationKeys.delete(oldKey)
    }
  }

  /**
   * Merge two accumulator states
   */
  private mergeAccumulatorStates(target: AccumulatorState, source: AccumulatorState): void {
    switch (target.type) {
      case '$sum':
      case '$count':
        target.value = (target.value as number) + (source.value as number)
        break
      case '$avg':
        target.value = (target.value as number) + (source.value as number)
        target.count = (target.count || 0) + (source.count || 0)
        break
      case '$min':
        if (source.value !== undefined && (target.value === undefined || (source.value as number) < (target.value as number))) {
          target.value = source.value
        }
        break
      case '$max':
        if (source.value !== undefined && (target.value === undefined || (source.value as number) > (target.value as number))) {
          target.value = source.value
        }
        break
      case '$first':
        // Keep target's first value
        break
      case '$last':
        // Use source's last value
        target.value = source.value
        break
      case '$push':
        target.values = [...(target.values || []), ...(source.values || [])]
        target.value = target.values
        break
      case '$addToSet':
        for (const val of source.values || []) {
          const key = JSON.stringify(val)
          if (!target.set!.has(key)) {
            target.set!.add(key)
            target.values!.push(val)
          }
        }
        target.value = target.values
        break
    }
  }

  private getGroupKey(event: T): string {
    if (this.keyExtractor) {
      return this.keyExtractor(event)
    }

    if (this.groupByFields.length === 0) {
      return 'undefined'
    }

    const keyParts: unknown[] = []
    for (const field of this.groupByFields) {
      keyParts.push(getFieldValue(event, field))
    }
    return JSON.stringify(keyParts.length === 1 ? keyParts[0] : keyParts)
  }

  private getWindowKey(window: Window): string {
    return `${window.start}|${window.end}|${window.key || ''}`
  }

  /**
   * Check if a key is a duplicate using O(1) bloom filter.
   */
  private isDuplicate(dedupKey: string, windowKey: string, timestamp: number): boolean {
    const config = this.options.deduplication
    if (!config?.enabled) return false

    // Use time-windowed bloom filter if configured
    if (this.timeWindowedBloomFilter) {
      return this.timeWindowedBloomFilter.mightContain(dedupKey, timestamp)
    }

    // Use global bloom filter for global windows
    if (this.globalBloomFilter) {
      return this.globalBloomFilter.mightContain(dedupKey)
    }

    // Use per-window bloom filter (for tumbling/sliding windows)
    const effectiveMode = this.getEffectiveDedupMode(windowKey)
    if (effectiveMode === 'bloom') {
      const bloomFilter = this.windowBloomFilters.get(windowKey)
      return bloomFilter ? bloomFilter.mightContain(dedupKey) : false
    }

    // Fallback to exact Set-based dedup
    const dedupSet = this.deduplicationKeys.get(windowKey)
    return dedupSet?.has(dedupKey) ?? false
  }

  /**
   * Mark a key as seen using O(1) bloom filter.
   */
  private markAsSeen(dedupKey: string, windowKey: string, timestamp: number): void {
    const config = this.options.deduplication
    if (!config?.enabled) return

    // Use time-windowed bloom filter if configured
    if (this.timeWindowedBloomFilter) {
      this.timeWindowedBloomFilter.add(dedupKey, timestamp)
      return
    }

    // Use global bloom filter for global windows
    if (this.globalBloomFilter) {
      this.globalBloomFilter.add(dedupKey)
      return
    }

    // Track item count for hybrid mode
    const currentCount = this.dedupItemCount.get(windowKey) || 0
    this.dedupItemCount.set(windowKey, currentCount + 1)

    const effectiveMode = this.getEffectiveDedupMode(windowKey)

    if (effectiveMode === 'bloom') {
      // Use per-window bloom filter
      if (!this.windowBloomFilters.has(windowKey)) {
        this.windowBloomFilters.set(
          windowKey,
          new BloomFilter({
            expectedItems: config.expectedItems || 100000,
            falsePositiveRate: config.falsePositiveRate || 0.01,
          })
        )
      }
      this.windowBloomFilters.get(windowKey)!.add(dedupKey)

      // If transitioning from exact to bloom, migrate existing keys
      if (this.deduplicationKeys.has(windowKey)) {
        const bloomFilter = this.windowBloomFilters.get(windowKey)!
        for (const key of this.deduplicationKeys.get(windowKey)!) {
          bloomFilter.add(key)
        }
        this.deduplicationKeys.delete(windowKey)
      }
    } else {
      // Use exact Set-based dedup
      if (!this.deduplicationKeys.has(windowKey)) {
        this.deduplicationKeys.set(windowKey, new Set())
      }
      this.deduplicationKeys.get(windowKey)!.add(dedupKey)
    }
  }

  /**
   * Get effective dedup mode, considering hybrid mode transitions.
   */
  private getEffectiveDedupMode(windowKey: string): 'exact' | 'bloom' {
    if (this.dedupMode === 'exact') return 'exact'
    if (this.dedupMode === 'bloom') return 'bloom'

    // Hybrid mode: switch to bloom when item count exceeds threshold
    const config = this.options.deduplication
    const threshold = config?.exactThreshold || 10000
    const itemCount = this.dedupItemCount.get(windowKey) || 0
    return itemCount >= threshold ? 'bloom' : 'exact'
  }

  /**
   * Evict expired dedup state for a window.
   */
  private evictExpiredDedupState(windowKey: string): void {
    this.deduplicationKeys.delete(windowKey)
    this.windowBloomFilters.delete(windowKey)
    this.dedupItemCount.delete(windowKey)
  }

  advanceWatermark(timestamp: number): void {
    const current = this.getCurrentWatermark()
    if (timestamp < current) {
      throw new Error('Watermark cannot go backwards')
    }
    this.windowManager.advanceWatermark(timestamp)

    // Advance time-windowed bloom filter if configured
    if (this.timeWindowedBloomFilter) {
      this.timeWindowedBloomFilter.advanceTime(timestamp)
    }

    // Evict expired window dedup state
    if (this.windowType !== 'global') {
      const allowedLateness = this.options.allowedLateness?.toMillis() || 0
      const cutoffTime = timestamp - allowedLateness

      for (const [windowKey, _] of this.windowAccumulators) {
        const window = this.parseWindowKey(windowKey)
        if (window.end < cutoffTime) {
          this.evictExpiredDedupState(windowKey)
        }
      }
    }
  }

  getCurrentWatermark(): number {
    return this.windowManager.getCurrentWatermark()
  }

  onResult(callback: (result: IncrementalResult<T>) => void): void {
    this.resultCallback = callback
  }

  onLateData(callback: (event: T, window: Window) => void): StreamingPipeline<T> {
    this.lateDataCallback = callback
    return this
  }

  private emitWindowResults(window: Window, elements: T[]): void {
    if (!this.resultCallback || !this.aggregationSpec) return

    const windowKey = this.getWindowKey(window)
    const windowAccs = this.windowAccumulators.get(windowKey)

    if (!windowAccs) return

    const aggregations = new Map<unknown, Record<string, unknown>>()

    for (const [groupKey, accStates] of windowAccs) {
      const result: Record<string, unknown> = {}
      for (const [field, state] of accStates) {
        result[field] = finalizeAccumulatorState(state)
      }

      // Parse group key back to original value
      let parsedKey: unknown
      try {
        parsedKey = JSON.parse(groupKey)
      } catch {
        parsedKey = groupKey === 'undefined' ? undefined : groupKey
      }

      aggregations.set(parsedKey, result)
    }

    // Calculate delta if enabled
    let delta: { [key: string]: unknown } | undefined
    if (this.options.emitDeltas) {
      const lastEmitted = this.lastEmittedValues.get(windowKey)
      if (lastEmitted) {
        delta = {}
        for (const [groupKey, result] of aggregations) {
          const lastResult = lastEmitted.get(String(groupKey))
          if (lastResult) {
            for (const [field, value] of Object.entries(result)) {
              if (typeof value === 'number' && typeof lastResult[field] === 'number') {
                delta[`${field}Delta`] = (value as number) - (lastResult[field] as number)
              }
            }
          }
        }
      }

      // Update last emitted
      const newLastEmitted = new Map<string, Record<string, unknown>>()
      for (const [groupKey, result] of aggregations) {
        newLastEmitted.set(String(groupKey), { ...result })
      }
      this.lastEmittedValues.set(windowKey, newLastEmitted)
    }

    // Apply projection if configured
    if (this.projectSpec) {
      const projectStage = createProjectStage<Record<string, unknown>>(this.projectSpec)
      for (const [groupKey, result] of aggregations) {
        const projected = projectStage.process([result])[0] as Record<string, unknown>
        aggregations.set(groupKey, projected)
      }
    }

    this.resultCallback({
      window,
      aggregations,
      delta,
    })

    // Check if trigger is purging
    if (this.options.trigger instanceof PurgingTrigger) {
      // Clear accumulator state and dedup state
      this.windowAccumulators.delete(windowKey)
      this.evictExpiredDedupState(windowKey)
    }
  }

  private fireAllWindows(): void {
    for (const [windowKey, windowAccs] of this.windowAccumulators) {
      // Parse window key - handle negative numbers properly
      // Key format: "start-end-key" where start/end can be negative
      const window = this.parseWindowKey(windowKey)
      this.emitWindowResults(window, [])
    }
  }

  /**
   * Parse a window key back into a Window object.
   * Uses '|' separator to avoid conflicts with dates/keys containing dashes.
   */
  private parseWindowKey(windowKey: string): Window {
    // Key format: "start|end|key" where key can contain any characters including dashes
    const parts = windowKey.split('|')
    const start = Number(parts[0])
    const end = Number(parts[1])
    // Join remaining parts in case key somehow contained '|' (unlikely but safe)
    const key = parts.slice(2).join('|') || undefined

    return { start, end, key }
  }

  createCheckpoint(): CheckpointState {
    const windowStates: CheckpointState['windowStates'] = []

    for (const [windowKey, windowAccs] of this.windowAccumulators) {
      const window = this.parseWindowKey(windowKey)

      const accumulatorStates: Record<string, unknown> = {}
      for (const [groupKey, accStates] of windowAccs) {
        const groupAccs: Record<string, unknown> = {}
        for (const [field, state] of accStates) {
          groupAccs[field] = {
            type: state.type,
            value: state.value,
            count: state.count,
          }
        }
        accumulatorStates[groupKey] = groupAccs
      }

      // Save bloom filter state for this window
      const bloomFilter = this.windowBloomFilters.get(windowKey)
      const dedupSet = this.deduplicationKeys.get(windowKey)

      windowStates.push({
        windowKey,
        window,
        elements: [],
        accumulatorStates,
        bloomFilterState: bloomFilter?.serialize(),
        dedupKeys: dedupSet ? Array.from(dedupSet) : undefined,
      })
    }

    return {
      watermark: this.getCurrentWatermark(),
      windowStates,
      accumulatorStates: {},
      globalBloomFilter: this.globalBloomFilter?.serialize(),
      dedupMode: this.dedupMode,
    }
  }

  restoreFromCheckpoint(state: CheckpointState): void {
    // Restore dedup mode
    if (state.dedupMode) {
      this.dedupMode = state.dedupMode
    }

    // Restore global bloom filter
    if (state.globalBloomFilter) {
      this.globalBloomFilter = BloomFilter.deserialize(state.globalBloomFilter)
    }

    // Restore window accumulators and dedup state
    for (const windowState of state.windowStates) {
      const windowAccs = new Map<string, Map<string, AccumulatorState>>()

      for (const [groupKey, groupAccs] of Object.entries(windowState.accumulatorStates)) {
        const accStates = new Map<string, AccumulatorState>()
        for (const [field, accState] of Object.entries(groupAccs as Record<string, unknown>)) {
          const acc = accState as { type: string; value: unknown; count?: number }
          accStates.set(field, {
            type: acc.type,
            value: acc.value,
            count: acc.count,
          })
        }
        windowAccs.set(groupKey, accStates)
      }

      this.windowAccumulators.set(windowState.windowKey, windowAccs)

      // Restore bloom filter state for this window
      if (windowState.bloomFilterState) {
        this.windowBloomFilters.set(
          windowState.windowKey,
          BloomFilter.deserialize(windowState.bloomFilterState)
        )
      }

      // Restore exact dedup keys
      if (windowState.dedupKeys) {
        this.deduplicationKeys.set(windowState.windowKey, new Set(windowState.dedupKeys))
      }
    }

    // Restore watermark
    if (state.watermark > Number.MIN_SAFE_INTEGER) {
      try {
        this.windowManager.advanceWatermark(state.watermark)
      } catch {
        // Watermark may already be ahead
      }
    }
  }

  dispose(): void {
    if (this.processingTimeInterval) {
      clearInterval(this.processingTimeInterval)
      this.processingTimeInterval = undefined
    }

    this.windowManager.dispose()
    this.windowAccumulators.clear()
    this.deduplicationKeys.clear()
    this.lastEmittedValues.clear()

    // Clear bloom filter state
    this.windowBloomFilters.clear()
    this.globalBloomFilter = undefined
    this.timeWindowedBloomFilter = undefined
    this.dedupItemCount.clear()

    this.resultCallback = undefined
    this.lateDataCallback = undefined
  }

  getActiveWindowCount(): number {
    return this.windowManager.getActiveWindowCount()
  }

  estimateMemoryUsage(): MemoryEstimate {
    let windowState = 0
    let accumulatorState = 0
    let dedupState = 0

    for (const [_, windowAccs] of this.windowAccumulators) {
      windowState += 100 // Window object overhead
      for (const [_, accStates] of windowAccs) {
        for (const [_, state] of accStates) {
          accumulatorState += 50 // Base state overhead
          if (Array.isArray(state.value)) {
            accumulatorState += state.value.length * 20
          }
          if (state.set) {
            accumulatorState += state.set.size * 30
          }
        }
      }
    }

    // Add dedup memory usage
    // Bloom filters: O(1) bounded memory
    for (const [_, bloomFilter] of this.windowBloomFilters) {
      dedupState += bloomFilter.memoryUsage
    }

    if (this.globalBloomFilter) {
      dedupState += this.globalBloomFilter.memoryUsage
    }

    if (this.timeWindowedBloomFilter) {
      dedupState += this.timeWindowedBloomFilter.memoryUsage
    }

    // Exact dedup Sets: O(n) memory
    for (const [_, dedupSet] of this.deduplicationKeys) {
      dedupState += dedupSet.size * 50
    }

    const total = windowState + accumulatorState + dedupState
    // Create a Number object with additional properties
    // This allows numeric comparisons while also having object properties
    const result = Object.assign(new Number(total), {
      windowState,
      accumulatorState,
      dedupState,
      total,
    })
    return result as MemoryEstimate
  }
}

// ============================================================================
// Factory Function
// ============================================================================

/**
 * Create a streaming pipeline
 */
export function createStreamingPipeline<T>(options: StreamingPipelineOptions<T>): StreamingPipeline<T> {
  return new StreamingPipelineImpl<T>(options)
}
