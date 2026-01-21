/**
 * @dotdo/do - THE Durable Object for Digital Objects
 *
 * This module provides the base DO class that serves as the foundation for building
 * Durable Objects with built-in entity storage, event handling, WebSocket support,
 * and scheduling capabilities.
 *
 * Architecture: The DO class uses composition over inheritance by delegating to
 * specialized handlers (StorageHandler, RPCHandler, AlarmHandler, WebSocketHandler).
 * This reduces the "God Object" anti-pattern while maintaining a clean facade API.
 *
 * @module @dotdo/do
 */
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import type { WorkflowContext } from './context'
import type { ThingsStore, EventsStore, RelationshipsStore, AuditLogStore, AuditContext, QueryBuilder } from '../db'
import { IntegrationRegistry } from '../integrations'
import { createLogger } from '../utils/logger'

// Import handlers for composition
import { StorageHandler } from './handlers/storage'
import { RPCHandler } from './handlers/rpc'
import { AlarmHandler } from './handlers/alarm'
import { WebSocketHandler } from './handlers/websocket'
import { DOHandlerRegistry } from './handlers/registry'

const logger = createLogger('[DO]')

/**
 * Base environment interface for DO instances.
 */
export interface DOEnv {
  [key: string]: unknown
}

/**
 * Options for configuring a DO instance.
 */
export interface DOOptions {
  /** Whether to enable CORS middleware. Defaults to true. */
  cors?: boolean
  /** Enable debug logging for handlers */
  debug?: boolean
}

/**
 * The base DO class - THE Durable Object for Digital Objects.
 *
 * DO = Durable Object = Digital Object
 *
 * This class provides a complete foundation for building Durable Objects with:
 * - **Entity Storage**: Built-in Things, Events, and Relationships stores with SQLite persistence
 * - **Workflow Context ($)**: Fluent API for event handlers, scheduling, and cross-DO RPC
 * - **WebSocket Support**: Real-time communication with connection management
 * - **Integration Registry**: Third-party service integrations
 * - **Audit Logging**: Automatic tracking of entity changes
 *
 * ## Architecture
 *
 * The DO class uses composition over inheritance. Instead of implementing all
 * functionality directly, it delegates to specialized handlers:
 *
 * - **StorageHandler**: Entity management (things, events, relationships)
 * - **RPCHandler**: RPC endpoint handling (/rpc, /rpc/batch)
 * - **AlarmHandler**: Alarm management and scheduling
 * - **WebSocketHandler**: WebSocket connection management
 *
 * This design reduces the "God Object" anti-pattern while maintaining a clean
 * facade API for consumers.
 *
 * @example
 * ```typescript
 * import { DO } from '@dotdo/do'
 *
 * class MyDO extends DO {
 *   constructor(state: DurableObjectState, env: Env) {
 *     super(state, env)
 *
 *     // Register event handlers using WorkflowContext ($)
 *     this.$.on.Customer.signup(async (event) => {
 *       await this.$.send({ type: 'welcome-email', payload: event.payload })
 *     })
 *
 *     // Schedule recurring tasks
 *     this.$.every.day.at('9am')(async () => {
 *       await this.generateDailyReport()
 *     })
 *   }
 *
 *   // Add custom routes
 *   protected routes(app: Hono): void {
 *     app.get('/customers', async (c) => {
 *       const customers = await this.things.list({ type: 'Customer' })
 *       return c.json(customers)
 *     })
 *   }
 * }
 * ```
 *
 * @see {@link WorkflowContext} for the $ API documentation
 * @see {@link ThingsStore} for entity CRUD operations
 * @see {@link EventsStore} for event emission and querying
 */
export class DO implements DurableObject {
  protected app: Hono
  protected state: DurableObjectState
  protected env: DOEnv
  protected $!: WorkflowContext
  private routesInitialized = false

  // Handler registry for composition
  private readonly handlers: DOHandlerRegistry

  // Direct handler references for performance (avoid registry lookup on hot paths)
  private readonly storageHandler: StorageHandler
  private readonly rpcHandler: RPCHandler
  private readonly alarmHandler: AlarmHandler
  private readonly websocketHandler: WebSocketHandler

  // Integration registry
  private _integrations: IntegrationRegistry

  constructor(state: DurableObjectState, env: DOEnv, options: DOOptions = {}) {
    this.state = state
    this.env = env
    this.app = new Hono()

    const debug = options.debug ?? false

    // Initialize handler registry
    this.handlers = new DOHandlerRegistry({ debug })

    // Initialize handlers with composition
    this.storageHandler = new StorageHandler()
    this.rpcHandler = new RPCHandler({ debug })
    this.alarmHandler = new AlarmHandler({ debug })
    this.websocketHandler = new WebSocketHandler({ debug })

    // Set state for alarm handler (needs it for storage access)
    this.alarmHandler.setState(state)

    // Register handlers
    this.handlers.register(this.storageHandler)
    this.handlers.register(this.rpcHandler)
    this.handlers.register(this.alarmHandler)
    this.handlers.register(this.websocketHandler)

    // Initialize integration registry
    this._integrations = new IntegrationRegistry()

    // Setup middleware
    if (options.cors !== false) {
      this.app.use('/*', cors())
    }

    // Setup default routes
    this.setupRoutes()
  }

  /**
   * Access the handler registry for advanced use cases.
   *
   * @example
   * ```typescript
   * // Get a specific handler
   * const storage = this.getHandlerRegistry().get<StorageHandler>('storage')
   * ```
   */
  protected getHandlerRegistry(): DOHandlerRegistry {
    return this.handlers
  }

  // ==========================================================================
  // WebSocket API (delegated to WebSocketHandler)
  // ==========================================================================

  /**
   * WebSocket manager for real-time communication.
   * Provides connection handling, message routing, and broadcast capabilities.
   *
   * @example
   * ```typescript
   * // In your DO class
   * this.ws.broadcast({ type: 'update', data: newData })
   * ```
   */
  get ws() {
    return this.websocketHandler.getManager()
  }

  // ==========================================================================
  // Integration API
  // ==========================================================================

  /**
   * Integration registry for third-party services.
   * Register and access integrations like Stripe, SendGrid, etc.
   *
   * @example
   * ```typescript
   * // Register an integration
   * this.integrations.register('stripe', stripeIntegration)
   *
   * // Use an integration
   * const stripe = this.integrations.get('stripe')
   * ```
   */
  get integrations(): IntegrationRegistry {
    return this._integrations
  }

  // ==========================================================================
  // Storage API (delegated to StorageHandler)
  // ==========================================================================

  /**
   * Things store for entity CRUD operations.
   * Provides create, read, update, delete, and list operations for typed entities.
   *
   * @example
   * ```typescript
   * // Create a customer
   * const customer = await this.things.create({
   *   $type: 'Customer',
   *   name: 'Alice',
   *   email: 'alice@example.com'
   * })
   *
   * // List all customers
   * const customers = await this.things.list({ type: 'Customer' })
   * ```
   */
  get things(): ThingsStore {
    return this.storageHandler.things
  }

  /**
   * Events store for immutable event logging and querying.
   * Emit events and query the event history.
   *
   * @example
   * ```typescript
   * // Emit an event
   * await this.events.emit({
   *   type: 'Customer.signup',
   *   payload: { customerId: '123', plan: 'pro' }
   * })
   *
   * // Query events
   * const signups = await this.events.query({ type: 'Customer.signup' })
   * ```
   */
  get events(): EventsStore {
    return this.storageHandler.events
  }

  /**
   * Relationships store for subject-predicate-object triples.
   * Create and query relationships between entities.
   *
   * @example
   * ```typescript
   * // Add a relationship
   * await this.relationships.add({
   *   subject: customerId,
   *   predicate: 'owns',
   *   object: orderId
   * })
   *
   * // Find related entities
   * const orders = await this.relationships.getRelated(customerId, 'owns')
   * ```
   */
  get relationships(): RelationshipsStore {
    return this.storageHandler.relationships
  }

  /**
   * Audit log store for tracking entity changes.
   * Query the audit history of who changed what and when.
   *
   * @example
   * ```typescript
   * // Query audit logs for an entity
   * const logs = await this.auditLogs.query({ entityId: customerId })
   * ```
   */
  get auditLogs(): AuditLogStore {
    return this.storageHandler.auditLogs
  }

  /**
   * Set the audit context for tracking who performed actions
   * Call this at the start of request handling
   */
  setAuditContext(context: AuditContext): void {
    this.storageHandler.setAuditContext(context)
  }

  /**
   * Get the current audit context
   */
  getAuditContext(): AuditContext {
    return this.storageHandler.getAuditContext()
  }

  /**
   * Create a query builder for cross-entity queries.
   * Enables complex queries with joins across Things, Events, and Relationships.
   *
   * @returns A QueryBuilder instance for constructing queries
   *
   * @example
   * ```typescript
   * const results = await this.query()
   *   .from('things')
   *   .where('$type', '=', 'Customer')
   *   .orderBy('$createdAt', 'desc')
   *   .limit(10)
   *   .execute()
   * ```
   */
  query(): QueryBuilder {
    return this.storageHandler.query()
  }

  // ==========================================================================
  // Route Setup (uses RPCHandler for RPC routes)
  // ==========================================================================

  private setupRoutes() {
    // Health check
    this.app.get('/', (c) => c.json({
      status: 'ok',
      id: this.state.id.toString(),
    }))

    // Delegate RPC routes to RPCHandler
    this.rpcHandler.setupRoutes(this.app, { target: this as unknown as Record<string, unknown> })

    // Storage info
    this.app.get('/info', async (c) => {
      const stored = await this.state.storage.list()
      return c.json({
        id: this.state.id.toString(),
        keys: stored.size,
      })
    })
  }

  /**
   * Override this method to add custom routes to the DO's Hono app.
   * Called once before the first fetch request is processed.
   *
   * @param app - The Hono application instance to add routes to
   *
   * @example
   * ```typescript
   * protected routes(app: Hono): void {
   *   app.get('/customers/:id', async (c) => {
   *     const customer = await this.things.get(c.req.param('id'))
   *     return c.json(customer)
   *   })
   *
   *   app.post('/customers', async (c) => {
   *     const data = await c.req.json()
   *     const customer = await this.things.create({ $type: 'Customer', ...data })
   *     return c.json(customer)
   *   })
   * }
   * ```
   */
  protected routes(_app: Hono): void {
    // Override in subclass
  }

  /**
   * Handle incoming HTTP requests to this Durable Object.
   * Delegates to the internal Hono app after initializing routes.
   *
   * @param request - The incoming HTTP request
   * @returns A Promise resolving to the HTTP response
   */
  async fetch(request: Request): Promise<Response> {
    // Allow subclasses to add routes (only once)
    if (!this.routesInitialized) {
      this.routes(this.app)
      this.routesInitialized = true
    }
    return this.app.fetch(request)
  }

  // ==========================================================================
  // Alarm API (delegated to AlarmHandler)
  // ==========================================================================

  /**
   * Alarm handler - processes scheduled work from $.every DSL
   *
   * This method is called by the Durable Object runtime when an alarm fires.
   * It executes all registered schedule handlers and one-time alarms,
   * then re-schedules recurring alarms.
   *
   * Subclasses can override this method but should call super.alarm()
   * to ensure scheduled work is processed.
   */
  async alarm(): Promise<void> {
    // Override in subclass or use $ scheduling
    // When $._schedules is available, delegate to alarm handler
    if (this.$ && (this.$ as unknown as { _schedules?: Map<string, unknown> })._schedules) {
      const schedules = (this.$ as unknown as { _schedules: Map<string, { cron: string; handler: () => Promise<void> }> })._schedules
      await this.alarmHandler.processAlarm(schedules)
    }
  }

  // ==========================================================================
  // WebSocket Handlers (delegated to WebSocketHandler)
  // ==========================================================================

  /**
   * Handle incoming WebSocket message
   * By default, routes to WebSocketManager handlers
   */
  async webSocketMessage(ws: WebSocket, message: ArrayBuffer | string): Promise<void> {
    await this.websocketHandler.handleMessage(ws, message)
  }

  /**
   * Handle WebSocket close event
   * By default, cleans up WebSocket tracking
   */
  async webSocketClose(ws: WebSocket, _code: number, _reason: string, _wasClean: boolean): Promise<void> {
    this.websocketHandler.handleClose(ws)
  }

  /**
   * Handle WebSocket error event
   * Override in subclass for custom error handling
   */
  async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    // Log with context - no silent catches
    const errorMessage = error instanceof Error ? error.message : 'Unknown WebSocket error'
    logger.error('WebSocket error:', errorMessage, error)
    this.websocketHandler.handleError(ws, error)
  }
}
