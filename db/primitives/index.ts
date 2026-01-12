/**
 * Primitives - Core building blocks for distributed data processing
 *
 * This module exports all primitives organized by category:
 * - Stores: Time-aware and columnar storage
 * - Streaming: Windowing, watermarks, and exactly-once processing
 * - Routing: Partition-aware key routing
 * - Schema: Dynamic schema evolution
 * - Utilities: Hash functions and other helpers
 *
 * @module db/primitives
 */

// =============================================================================
// STORES
// =============================================================================

// Temporal Store - Time-aware key-value storage with versioning and snapshots
export {
  createTemporalStore,
  type TemporalStore,
  type TemporalStoreOptions,
  type SnapshotId,
  type SnapshotInfo,
  type TimeRange,
  type PutOptions,
  type Duration as TemporalDuration,
  type RetentionPolicy,
  type PruneStats,
} from './temporal-store'

// Typed Column Store - Columnar storage with compression codecs
export {
  createColumnStore,
  type TypedColumnStore,
  type ColumnType,
  type ComparisonOp,
  type Predicate,
  type AggregateFunction,
  type ColumnBatch,
  type BloomFilter,
} from './typed-column-store'

// =============================================================================
// STREAMING
// =============================================================================

// Window Manager - Stream windowing (tumbling, sliding, session, global)
export {
  WindowManager,
  type WindowAssigner,
  type WindowAssignerType,
  type Window,
  type WindowState,
  type LateDataHandler,
  type Duration as WindowDuration,
  // Duration helpers
  hours,
  minutes,
  seconds,
  milliseconds,
  // Trigger types
  TriggerResult,
  Trigger,
  EventTimeTrigger,
  CountTrigger,
  ProcessingTimeTrigger,
  PurgingTrigger,
} from './window-manager'

// Watermark Service - Event-time progress tracking
export {
  createWatermarkService,
  WatermarkService,
  type WatermarkServiceInterface,
  type Duration as WatermarkDuration,
  type Unsubscribe,
} from './watermark-service'

// Exactly-Once Context - Transactional processing with deduplication
export {
  createExactlyOnceContext,
  ExactlyOnceContext,
  type ExactlyOnceContextInterface,
  type ExactlyOnceContextOptions,
  type CheckpointBarrier,
  type CheckpointState,
  type Transaction,
} from './exactly-once-context'

// =============================================================================
// ROUTING
// =============================================================================

// Keyed Router - Partition-aware routing for distributed processing
export {
  createKeyedRouter,
  type KeyedRouter,
  type KeyedRouterOptions,
  KeyedRouterImpl,
} from './keyed-router'

// =============================================================================
// SCHEMA
// =============================================================================

// Schema Evolution - Dynamic schema management
export {
  createSchemaEvolution,
  createEmptySchema,
  fieldTypesEqual,
  canWiden,
  fieldTypeToString,
  type SchemaEvolution,
  type SchemaEvolutionOptions,
  type Schema,
  type SchemaDiff as EvolutionSchemaDiff,
  type CompatibilityResult,
  type SchemaVersion as EvolutionSchemaVersion,
  type HistoryRetentionPolicy,
  type HistoryPruneStats,
  type FieldType,
  type PrimitiveFieldType,
  type ArrayFieldType,
  type MapFieldType,
  type StructFieldType,
  type Duration as SchemaDuration,
} from './schema-evolution'

// =============================================================================
// STATE MANAGEMENT
// =============================================================================

// StatefulOperator - Flink-style stream state management
export {
  // Core types
  type StateBackend,
  type StateSnapshot,
  type StateDescriptor,
  type StateTTLConfig,
  type StateAccess,
  type StateEntry,
  type StateSerializer,
  // InMemory backend
  InMemoryStateBackend,
  // KeyedState
  type KeyedState,
  type Partitioner,
  HashPartitioner,
  RangePartitioner,
  createKeyedState,
  // WindowState (renamed to avoid conflict with window-manager)
  type WindowState as StatefulWindowState,
  type WindowKey,
  type WindowAssigner as StatefulWindowAssigner,
  TumblingWindowAssigner as StatefulTumblingWindowAssigner,
  SlidingWindowAssigner as StatefulSlidingWindowAssigner,
  SessionWindowAssigner as StatefulSessionWindowAssigner,
  createWindowState,
  // CheckpointBarrier (renamed to avoid conflict with exactly-once-context)
  type CheckpointBarrier as StatefulCheckpointBarrier,
  type CheckpointOptions as StatefulCheckpointOptions,
  type CheckpointResult,
  type CheckpointSource,
  type CheckpointSink,
  type CheckpointCoordinatorConfig,
  BarrierAligner,
  CheckpointCoordinator,
  // TTL
  type TTLPolicy,
  type CleanupStrategy,
  type CleanupResult,
  type AlarmScheduler,
  TTLStateWrapper,
  // Recovery
  type CheckpointMetadata,
  type CheckpointStore,
  type StatefulOperator,
  StateRecoveryManager,
  // Metrics
  type StateMetrics,
  type MetricsRegistry,
  type Counter as StateCounter,
  type Gauge as StateGauge,
  type Histogram as StateHistogram,
  MetricsStateWrapper,
  createStateMetrics,
} from './stateful-operator'

// =============================================================================
// ORCHESTRATION
// =============================================================================

// DAGScheduler - Workflow orchestration with dependency resolution
export {
  // Core types
  type TaskNode,
  type TaskNodeOptions,
  type DAG,
  type DAGOptions,
  type DAGRun,
  type TaskResult,
  type TaskStatus,
  type DAGRunStatus,
  type TaskContext,
  // Dependency resolution
  type DependencyResolver,
  createDependencyResolver,
  // Factories
  createTaskNode,
  createDAG,
  dag,
  task,
  // Parallel execution
  type ParallelExecutor,
  type ExecutorOptions,
  createParallelExecutor,
  // Retry policies
  type RetryPolicy,
  type RetryPolicyInstance,
  type BackoffStrategy,
  type FixedBackoff,
  type ExponentialBackoff,
  type ExponentialJitterBackoff,
  type CustomBackoff,
  createRetryPolicy,
  // State persistence
  type DAGStateStore,
  type DAGRunState,
  type ListRunsOptions,
  createInMemoryStateStore,
  // Cron triggers
  type CronTrigger,
  type CronTriggerOptions,
  type ParsedCron,
  type ScheduleTrigger,
  type CronScheduleTrigger,
  type IntervalScheduleTrigger,
  type EventScheduleTrigger,
  createCronTrigger,
  parseCronExpression,
  // Dynamic tasks
  type DynamicTaskGenerator,
  // Cross-DAG dependencies
  type ExternalDependency,
  type DAGTrigger,
  type Sensor,
  type SensorOptions,
  createSensor,
} from './dag-scheduler'

// =============================================================================
// EVENTS
// =============================================================================

// BusinessEventStore - Universal 5W+H event capture (EPCIS-extended)
export {
  // Factory
  createBusinessEventStore,
  // Event Classes
  ObjectEvent,
  AggregationEvent,
  TransactionEvent,
  TransformationEvent,
  // Types
  type BusinessEventStore,
  type BusinessEvent,
  type EventAction,
  type EventType,
  type EventLinkType,
  type BusinessStep,
  type Disposition,
  type ActorType,
  type ChannelType,
  type EPCList,
  type QuantityElement,
  type BusinessTransaction,
  type SourceDest,
  type Party,
  type Location,
  type EventLink,
  type EventQuery,
  type QueryOptions,
  type ObjectState,
  type ObjectHistory,
  type CausationChain,
  // Event Options
  type BaseEventOptions,
  type ObjectEventOptions,
  type AggregationEventOptions,
  type TransactionEventOptions,
  type TransformationEventOptions,
} from './business-event-store'

// =============================================================================
// ANALYTICS
// =============================================================================

// AnalyticsCollector - Segment-compatible event collection
export {
  // Factory
  createAnalyticsCollector,
  // Class
  AnalyticsCollector,
  // Types
  type AnalyticsCollectorOptions,
  type AnalyticsContext,
  type TrackEvent,
  type PageEvent,
  type ScreenEvent,
  type IdentifyEvent,
  type GroupEvent,
  type AliasEvent,
  type Session,
  type UserIdentity,
  type BatchResult,
  type Destination,
  type EventMiddleware,
  type DeviceInfo,
  type OSInfo,
  type BrowserInfo,
  type CampaignInfo,
  type ReferrerInfo,
} from './analytics-collector'

// =============================================================================
// CONVERSATION
// =============================================================================

// ConversationEngine - Multi-channel messaging and state machines
export {
  // Factory
  createConversationEngine,
  createChannelAdapter,
  // Implementation class
  ConversationEngineImpl,
  // Types - Core
  type ConversationEngineConfig,
  type Conversation,
  type ConversationOptions,
  type ConversationUpdateOptions,
  type ConversationStatus,
  type CloseOptions,
  type ReopenOptions,
  // Types - Message
  type Message,
  type MessageOptions,
  type MessageContent,
  type MessageContentType,
  type MessageStatus,
  type MessageAttachment,
  type GetMessagesOptions,
  // Types - Participant
  type Participant,
  type ParticipantOptions,
  type ParticipantRole,
  // Types - State Machine
  type ConversationState,
  type StateTransition,
  type StateConfig,
  type TransitionOptions,
  type TransitionResult,
  type TimeoutAction,
  type TimeoutConfig,
  type StateHistoryEntry,
  type TimeoutHandler,
  // Types - Channel
  type Channel,
  type ChannelType as ConversationChannelType,
  type ChannelConfig,
  type ChannelAdapter,
  // Types - Routing
  type Queue,
  type AssignmentOptions,
  type EscalationOptions,
  type TransferOptions as ConversationTransferOptions,
  type EscalationRecord,
  type TransferRecord,
  type RoutingRule,
  type Priority,
  type EscalationHandler,
  // Types - Template
  type MessageTemplate,
  type TemplateVariables,
  type TemplatedMessageOptions,
  // Types - Query
  type ConversationQuery,
  type QueryResult as ConversationQueryResult,
  // Types - Events
  type EventType as ConversationEventType,
  type EventHandler as ConversationEventHandler,
} from './conversation-engine'

// =============================================================================
// NOTIFICATIONS
// =============================================================================

// NotificationRouter - Multi-channel notification delivery
export {
  // Factory
  createNotificationRouter,
  // Class
  NotificationRouter,
  // Duration helpers
  hours as notificationHours,
  minutes as notificationMinutes,
  seconds as notificationSeconds,
  // Types - Core
  type NotificationRouterOptions,
  type Notification,
  type NotificationOptions,
  type NotificationContent,
  type NotificationPayload,
  type NotificationResult,
  type Recipient,
  // Types - Delivery
  type DeliveryStatus,
  type DeliveryRecord,
  // Types - Channels
  type ChannelType as NotificationChannelType,
  type ChannelAdapter as NotificationChannelAdapter,
  type ChannelConfig as NotificationChannelConfig,
  type Channel as NotificationChannel,
  // Types - Templates
  type NotificationTemplate,
  type TemplateVariables as NotificationTemplateVariables,
  type ChannelTemplate as NotificationChannelTemplate,
  // Types - Preferences
  type UserPreferences as NotificationUserPreferences,
  type PreferenceOptions as NotificationPreferenceOptions,
  type ChannelPreference as NotificationChannelPreference,
  type FrequencyLimit as NotificationFrequencyLimit,
  type QuietHours,
  type DigestPreference,
  // Types - Rate Limiting
  type RateLimitConfig,
  type RateLimitResult,
  type RateLimitStatus,
  // Types - Retry
  type RetryPolicy as NotificationRetryPolicy,
  type RetryResult as NotificationRetryResult,
  // Types - Digest
  type DigestConfig,
  type DigestBatch,
  // Types - Events
  type NotificationEventType,
  type NotificationEventHandler,
  // Types - Stats
  type NotificationStats,
} from './notifications'

// =============================================================================
// COMMERCE
// =============================================================================

// CommerceEngine - E-commerce primitives for products, carts, orders, pricing, and inventory
export {
  // Factory
  createCommerceEngine,
  // Class
  CommerceEngine,
  // Types - Product
  type Product,
  type ProductVariant,
  type ProductStatus,
  type ProductCreateOptions,
  type ProductUpdateOptions,
  type ProductVariantCreateOptions,
  type ProductVariantUpdateOptions,
  // Types - Cart
  type Cart,
  type CartItem,
  type CartStatus,
  type CartCreateOptions,
  type CartItemAddOptions,
  type AppliedDiscount,
  // Types - Order
  type Order,
  type OrderItem,
  type OrderStatus,
  type OrderNote,
  type PaymentDetails,
  type ShippingDetails,
  type CancellationDetails,
  type RefundDetails,
  type Fulfillment,
  type CheckoutOptions,
  type ShipOptions,
  type FulfillOptions,
  type CancelOptions,
  type RefundOptions,
  type MarkPaidOptions,
  // Types - Pricing
  type Price,
  type Discount,
  type DiscountType,
  type DiscountCreateOptions,
  type DiscountValidationResult,
  type TaxRate,
  type TaxRateCreateOptions,
  type TaxCalculation,
  type TaxCalculationOptions,
  type PriceRule,
  type PriceRuleType,
  type PriceRuleCreateOptions,
  type VolumeTier,
  type PriceCalculationOptions,
  // Types - Inventory
  type InventoryLevel,
  type InventoryReservation,
  type InventoryAdjustment,
  type SetInventoryLevelOptions,
  type ReserveOptions,
  type AdjustOptions,
  type TransferOptions as InventoryTransferOptions,
  type BackorderPolicy,
  // Types - Common
  type Address,
  type CommerceEngineConfig,
} from './commerce-engine'

// =============================================================================
// DATA CONTRACT
// =============================================================================

// DataContract - Schema validation, versioning, and evolution
export {
  // Factory functions
  createSchema,
  createRegistry,
  // Version utilities
  SchemaVersion,
  // Types - Core
  type DataContract,
  type JSONSchema,
  type JSONSchemaType,
  type SchemaMetadata,
  type CreateSchemaInput,
  // Types - Validation
  type ValidationError,
  type ValidationResult,
  // Types - Versioning
  type ParsedVersion,
  type SchemaVersionEntry,
  type CompatibilityCheck,
  type SchemaDiff as ContractSchemaDiff,
  // Types - Migration
  type Migration,
  type MigrationChange,
  // Types - Registry
  type SchemaRegistry,
  type ListOptions,
} from './data-contract'

// =============================================================================
// UTILITIES
// =============================================================================

// MurmurHash3 - Fast non-cryptographic hash function
export { murmurHash3, murmurHash3_32 } from './utils/murmur3'

// =============================================================================
// SEMANTIC LAYER
// =============================================================================

// SemanticLayer - Metrics, dimensions, and cubes for business intelligence
export {
  // Factory
  SemanticLayer,
  // Helper Classes
  Cube,
  Metric,
  Dimension,
  PreAggregation,
  // Error Types
  SemanticLayerError,
  CubeNotFoundError,
  InvalidQueryError,
  CacheError,
  // Types - Definitions
  type CubeDefinition,
  type MetricDefinition,
  type DimensionDefinition,
  type JoinDefinition,
  type PreAggregationDefinition,
  // Types - Query
  type SemanticQuery,
  type QueryFilter,
  type TimeDimensionQuery,
  type OrderSpec,
  type QueryResult as SemanticQueryResult,
  // Types - Configuration
  type SemanticLayerConfig,
  type CacheConfig,
  type CacheStats,
  type QueryExecutor,
  // Types - Metadata
  type CubeMeta,
  type SchemaMeta,
  // Types - Enums
  type MetricType,
  type DimensionType,
  type Granularity,
  type FilterOperator,
  type JoinRelationship,
  type SQLDialect,
} from './semantic-layer'

// =============================================================================
// CDC (Change Data Capture)
// =============================================================================

// CDCStream - Debezium-style change data capture
export {
  // Stream
  CDCStream,
  createCDCStream,
  ChangeType,
  type ChangeEvent as CDCChangeEvent,
  type CDCPosition,
  type ChangeMetadata as CDCChangeMetadata,
  type SchemaChangeEvent as CDCSchemaChangeEvent,
  type ChangeHandler as CDCChangeHandler,
  type BatchHandler as CDCBatchHandler,
  type SchemaChangeHandler as CDCSchemaChangeHandler,
  type DeadLetterHandler as CDCDeadLetterHandler,
  type ChangeFilter as CDCChangeFilter,
  type MetadataEnricher as CDCMetadataEnricher,
  type ChangeOptions as CDCChangeOptions,
  type CDCStreamStats,
  type CDCCheckpointState,
  type CDCStreamOptions,
  // Capture
  PollingCapture,
  createPollingCapture,
  LogCapture,
  createLogCapture,
  EventCapture,
  createEventCapture,
  type CapturedChange,
  type CaptureAdapter,
  type CaptureCheckpoint,
  type CaptureChangeHandler,
  type CaptureErrorHandler,
  type PollingDataSource,
  type PollingCaptureOptions,
  type LogParser,
  type LogCaptureOptions,
  type EventMapper,
  type EventCaptureOptions,
  // Transform
  TransformPipeline as CDCTransformPipeline,
  createTransformPipeline as createCDCTransformPipeline,
  map as cdcMap,
  filter as cdcFilter,
  project as cdcProject,
  enrich as cdcEnrich,
  flatten as cdcFlatten,
  aggregate as cdcAggregate,
  debounce as cdcDebounce,
  type Transformer as CDCTransformer,
  type PipelineStats as CDCPipelineStats,
  type MapFn as CDCMapFn,
  type FilterPredicate as CDCFilterPredicate,
  type FieldPath as CDCFieldPath,
  type ProjectionConfig as CDCProjectionConfig,
  type EnrichFn as CDCEnrichFn,
  type EnrichOptions as CDCEnrichOptions,
  type FlattenOptions as CDCFlattenOptions,
  type AggregateOptions as CDCAggregateOptions,
  type DebounceOptions as CDCDebounceOptions,
  // Sink
  MemorySink as CDCMemorySink,
  createMemorySink as createCDCMemorySink,
  WebhookSink as CDCWebhookSink,
  createWebhookSink as createCDCWebhookSink,
  QueueSink as CDCQueueSink,
  createQueueSink as createCDCQueueSink,
  MultiSink as CDCMultiSink,
  createMultiSink as createCDCMultiSink,
  FileSink as CDCFileSink,
  createFileSink as createCDCFileSink,
  type Sink as CDCSink,
  type SinkResult as CDCSinkResult,
  type SinkOptions as CDCSinkOptions,
  type MemorySinkOptions as CDCMemorySinkOptions,
  type MemorySinkFilter as CDCMemorySinkFilter,
  type WebhookSinkOptions as CDCWebhookSinkOptions,
  type QueueSinkOptions as CDCQueueSinkOptions,
  type SinkRoute as CDCSinkRoute,
  type MultiSinkOptions as CDCMultiSinkOptions,
  type FileFormat as CDCFileFormat,
  type FileSinkOptions as CDCFileSinkOptions,
  type ParquetMetadata as CDCParquetMetadata,
} from './cdc'
