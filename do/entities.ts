// Entity Management - Integration of db stores into DO class
// See do-7rf.6.5 and do-xebw (audit logging)

import {
  createThingsStoreWithAdapter,
  createEventsStoreWithAdapter,
  createRelationshipsStoreWithAdapter,
  createEventsStore,
  createRelationshipsStore,
  createQuery,
  createAuditLogStore,
  MemoryStorageAdapter,
  defaultAuditConfig,
  maskSensitiveFields,
  toJsonObject,
  TransactionError,
} from '@dotdo/db'
import type {
  ThingsStore,
  EventsStore,
  RelationshipsStore,
  AuditLogStore,
  AuditContext,
  AuditLogConfig,
  Thing,
  Relationship,
  BaseRelationship,
  RelationshipQuery,
  RelationshipInput,
  QueryBuilder,
  StorableData,
  StorageAdapter,
  BulkUpdateItem,
} from '@dotdo/db'

/**
 * Options for EntityManager
 */
export interface EntityManagerOptions {
  /** Audit logging configuration */
  auditConfig?: Partial<AuditLogConfig>
  /**
   * Optional shared storage adapter for all stores.
   * When provided, all stores (things, events, relationships) share this adapter,
   * enabling atomic multi-operation transactions via withTransaction().
   * If not provided, each store gets its own MemoryStorageAdapter (legacy behavior).
   */
  adapter?: StorageAdapter
}

/**
 * Entity Manager wraps the base stores and adds event emission on entity changes.
 * Also provides audit logging for all CRUD operations (do-xebw).
 * Supports atomic multi-operation transactions via withTransaction() (do-9mrsg).
 *
 * ## Cloudflare DO Storage Limits
 *
 * When backed by real DO storage, entity data is subject to CF limits:
 * - Individual entity values must be < **128 KB** (MAX_VALUE_SIZE)
 * - Total storage per DO must be < **10 GB** (MAX_STORAGE_GB)
 * - Batch get/put operations limited to **128** keys per call
 * - list() operations return at most **1000** entries per call
 *
 * Use {@link StorageGuard} to validate large entities before writing.
 *
 * @see https://developers.cloudflare.com/durable-objects/platform/limits/
 */
export class EntityManager {
  private _things: ThingsStore
  private _events: EventsStore
  private _relationships: RelationshipsStore
  private _auditLogs: AuditLogStore
  private _auditConfig: AuditLogConfig
  private _auditContext: AuditContext
  /** Shared adapter for transactional operations (do-9mrsg) */
  private _adapter: StorageAdapter | null
  /** Track whether a transaction is currently in progress */
  private _inTransaction = false
  /** Cached wrapper objects to avoid per-access closure allocations */
  private _thingsWrapper: ThingsStore | null = null
  private _relationshipsWrapper: RelationshipsStore | null = null

  constructor(options: EntityManagerOptions = {}) {
    const adapter = options.adapter ?? null
    this._adapter = adapter

    if (adapter) {
      // Use shared adapter for all stores (do-9mrsg) - enables atomic transactions
      this._things = createThingsStoreWithAdapter(adapter)
      this._events = createEventsStoreWithAdapter(adapter)
      this._relationships = createRelationshipsStoreWithAdapter(adapter)
    } else {
      // Legacy behavior: each store gets its own MemoryStorageAdapter
      this._things = createThingsStoreWithAdapter(new MemoryStorageAdapter())
      this._events = createEventsStore()
      this._relationships = createRelationshipsStore()
    }
    this._auditLogs = createAuditLogStore()
    this._auditConfig = { ...defaultAuditConfig, ...options.auditConfig }
    this._auditContext = { actor: 'system' }
  }

  /**
   * Set the audit context for subsequent operations
   * Call this at the start of request handling
   */
  setAuditContext(context: AuditContext): void {
    this._auditContext = context
  }

  /**
   * Get the current audit context
   */
  getAuditContext(): AuditContext {
    return this._auditContext
  }

  /**
   * Execute a function within an atomic transaction (do-9mrsg).
   *
   * All store operations (things, events, relationships) performed inside the
   * callback will either all succeed or all be rolled back if an error occurs.
   *
   * Requires a shared StorageAdapter to be provided in the constructor options.
   * Without a shared adapter, throws a TransactionError.
   *
   * ## Important: Cloudflare Durable Objects
   *
   * In Cloudflare DOs, this uses the adapter's transaction() method:
   * - MemoryStorageAdapter: Snapshot/restore for atomicity
   * - SQLiteStorageAdapter: transactionSync() for synchronous operations,
   *   or automatic atomicity for consecutive writes without await
   *
   * Nesting is not supported -- calling withTransaction() inside another
   * withTransaction() will throw a TransactionError.
   *
   * @param fn - The function to execute within the transaction
   * @returns The result of the function
   * @throws TransactionError if no shared adapter is configured or if nesting is attempted
   *
   * @example
   * ```typescript
   * await entityManager.withTransaction(async () => {
   *   const customer = await things.create({ $type: 'Customer', name: 'Alice' })
   *   await relationships.add({ subject: customer.$id, predicate: 'belongs_to', object: orgId })
   *   await events.emit({ type: 'Customer.created', payload: { id: customer.$id } })
   * })
   * ```
   */
  async withTransaction<T>(fn: () => Promise<T>): Promise<T> {
    if (!this._adapter) {
      throw new TransactionError(
        'withTransaction() requires a shared StorageAdapter. ' +
        'Create EntityManager with { adapter: new MemoryStorageAdapter() } to enable transactions.'
      )
    }

    if (this._inTransaction) {
      throw new TransactionError(
        'Nested transactions are not supported. ' +
        'withTransaction() was called while another transaction is already in progress.'
      )
    }

    this._inTransaction = true
    try {
      const result = await this._adapter.transaction(fn)
      return result
    } catch (error) {
      // The adapter.transaction() handles rollback internally.
      // Re-throw as TransactionError if it isn't one already.
      if (error instanceof TransactionError) {
        throw error
      }
      throw new TransactionError(
        `Transaction failed: ${error instanceof Error ? error.message : String(error)}`,
        error instanceof Error ? error : undefined
      )
    } finally {
      this._inTransaction = false
    }
  }

  /**
   * Check if a transaction is currently in progress.
   */
  get inTransaction(): boolean {
    return this._inTransaction
  }

  /**
   * Direct access to audit logs store
   */
  get auditLogs(): AuditLogStore {
    return this._auditLogs
  }

  /**
   * Helper to log audit entries if enabled
   */
  private async logAudit<T extends StorableData = StorableData>(
    action: string,
    resource: string,
    resourceId?: string,
    details?: Partial<T>,
    level: 'info' | 'warn' | 'error' | 'security' = 'info'
  ): Promise<void> {
    if (!this._auditConfig.enabled) return

    // Mask sensitive fields in details
    const maskedDetails = details
      ? maskSensitiveFields(details, this._auditConfig.maskFields)
      : undefined

    await this._auditLogs.log({
      actor: this._auditContext.actor,
      action,
      resource,
      ...(resourceId !== undefined && { resourceId }),
      level,
      ...(maskedDetails !== undefined && { details: maskedDetails }),
      ...(this._auditContext.correlationId !== undefined && { correlationId: this._auditContext.correlationId }),
    })
  }

  /**
   * Things store with event emission and audit logging (cached wrapper)
   */
  get things(): ThingsStore {
    if (this._thingsWrapper) return this._thingsWrapper

    const baseStore = this._things
    const eventsStore = this._events
    const logAudit = this.logAudit.bind(this)

    this._thingsWrapper = {
      async create<D extends Partial<StorableData> & { $type: string }>(data: D) {
        const thing = await baseStore.create(data)

        // Emit Thing.created event
        // Use toJsonObject to safely convert Thing to JsonValue (strips undefined)
        await eventsStore.emit({
          type: 'Thing.created',
          payload: toJsonObject(thing),
          source: thing.$id
        })

        // Audit log
        await logAudit('create', thing.$type, thing.$id, { name: (thing as Record<string, unknown>)['name'] as string })

        return thing
      },

      async get(id: string): Promise<Thing | null> {
        return baseStore.get(id)
      },

      async update(id: string, data: Partial<Omit<Thing, '$id' | '$type'>>): Promise<Thing> {
        const thing = await baseStore.update(id, data)

        // Emit Thing.updated event
        // Use toJsonObject to safely convert Thing to JsonValue (strips undefined)
        await eventsStore.emit({
          type: 'Thing.updated',
          payload: toJsonObject(thing),
          source: thing.$id
        })

        // Audit log
        await logAudit('update', thing.$type, thing.$id, { fields: Object.keys(data) })

        return thing
      },

      async delete(id: string): Promise<void> {
        const thing = await baseStore.get(id)
        await baseStore.delete(id)

        // Emit Thing.deleted event
        if (thing) {
          await eventsStore.emit({
            type: 'Thing.deleted',
            payload: { $id: id, $type: thing.$type },
            source: id
          })

          // Audit log
          await logAudit('delete', thing.$type, id)
        }
      },

      async list(options?: { type?: string; limit?: number; offset?: number }): Promise<Thing[]> {
        return baseStore.list(options)
      },

      async bulkCreate<D extends Partial<StorableData> & { $type: string }>(things: D[]) {
        const created = await baseStore.bulkCreate(things)

        // Emit events in a single batch (no sequential await loop)
        const emitPromises: Promise<unknown>[] = new Array(created.length)
        for (let i = 0; i < created.length; i++) {
          const thing = created[i]!
          emitPromises[i] = eventsStore.emit({
            type: 'Thing.created',
            payload: toJsonObject(thing),
            source: thing.$id
          })
        }
        await Promise.all(emitPromises)

        // Log a single bulk audit entry
        const typeSet = new Set<string>()
        const ids: string[] = new Array(created.length)
        for (let i = 0; i < created.length; i++) {
          const thing = created[i]!
          typeSet.add(thing.$type)
          ids[i] = thing.$id
        }
        await logAudit('bulk_create', 'Thing', undefined, {
          count: created.length,
          types: [...typeSet],
          ids
        })

        return created
      },

      async bulkUpdate(items: BulkUpdateItem<StorableData>[]) {
        const updated = await baseStore.bulkUpdate(items)

        // Emit events in a single batch (no sequential await loop)
        const emitPromises: Promise<unknown>[] = new Array(updated.length)
        const ids: string[] = new Array(updated.length)
        for (let i = 0; i < updated.length; i++) {
          const thing = updated[i]!
          ids[i] = thing.$id
          emitPromises[i] = eventsStore.emit({
            type: 'Thing.updated',
            payload: toJsonObject(thing),
            source: thing.$id
          })
        }
        await Promise.all(emitPromises)

        // Log a single bulk audit entry
        const allFields = new Set<string>()
        for (let i = 0; i < items.length; i++) {
          const keys = Object.keys(items[i]!.data)
          for (let j = 0; j < keys.length; j++) allFields.add(keys[j]!)
        }
        await logAudit('bulk_update', 'Thing', undefined, {
          count: updated.length,
          ids,
          fields: [...allFields]
        })

        return updated
      },

      async bulkDelete(ids: string[]) {
        // Batch-fetch things before deletion to capture types (avoid N+1 sequential get)
        const deletedThings: Thing[] = []
        if (baseStore.getMany) {
          const map = await baseStore.getMany(ids)
          for (let i = 0; i < ids.length; i++) {
            const thing = map.get(ids[i]!)
            if (thing !== undefined) deletedThings.push(thing)
          }
        } else {
          for (let i = 0; i < ids.length; i++) {
            const thing = await baseStore.get(ids[i]!)
            if (thing !== null) deletedThings.push(thing)
          }
        }

        await baseStore.bulkDelete(ids)

        // Emit events in a single batch
        const typeSet = new Set<string>()
        const emitPromises: Promise<unknown>[] = new Array(deletedThings.length)
        for (let i = 0; i < deletedThings.length; i++) {
          const thing = deletedThings[i]!
          typeSet.add(thing.$type)
          emitPromises[i] = eventsStore.emit({
            type: 'Thing.deleted',
            payload: { $id: thing.$id, $type: thing.$type },
            source: thing.$id
          })
        }
        await Promise.all(emitPromises)

        // Log a single bulk audit entry
        await logAudit('bulk_delete', 'Thing', undefined, {
          count: ids.length,
          ids,
          types: [...typeSet]
        })
      }
    }

    return this._thingsWrapper
  }

  /**
   * Events store (direct access, no wrapping needed)
   */
  get events(): EventsStore {
    return this._events
  }

  /**
   * Relationships store with event emission and audit logging (cached wrapper)
   */
  get relationships(): RelationshipsStore {
    if (this._relationshipsWrapper) return this._relationshipsWrapper

    const baseStore = this._relationships
    const eventsStore = this._events
    const logAudit = this.logAudit.bind(this)

    this._relationshipsWrapper = {
      async add(rel: RelationshipInput): Promise<Relationship> {
        const relationship = await baseStore.add(rel)

        // Emit Relationship.added event
        // Relationship has only primitive fields so it's safe to use toJsonObject
        await eventsStore.emit({
          type: 'Relationship.added',
          payload: toJsonObject(relationship as StorableData),
          source: relationship.subject
        })

        // Audit log
        await logAudit('create', 'Relationship', undefined, {
          subject: rel.subject,
          predicate: rel.predicate,
          object: rel.object
        })

        return relationship
      },

      async remove(rel: Pick<BaseRelationship, 'subject' | 'predicate' | 'object'>): Promise<void> {
        await baseStore.remove(rel)

        // Emit Relationship.removed event
        await eventsStore.emit({
          type: 'Relationship.removed',
          payload: rel,
          source: rel.subject
        })

        // Audit log
        await logAudit('delete', 'Relationship', undefined, {
          subject: rel.subject,
          predicate: rel.predicate,
          object: rel.object
        })
      },

      async find(query: RelationshipQuery): Promise<Relationship[]> {
        return baseStore.find(query)
      },

      async getRelated(subjectId: string, predicate: string): Promise<string[]> {
        return baseStore.getRelated(subjectId, predicate)
      },

      async getRelatedTo(objectId: string, predicate: string): Promise<string[]> {
        return baseStore.getRelatedTo(objectId, predicate)
      }
    }

    return this._relationshipsWrapper
  }

  /**
   * Query builder factory
   */
  query<T extends StorableData = StorableData>(): QueryBuilder<T> {
    return createQuery<T>(this.things)
  }
}

/**
 * Mixin to add entity management to DO classes
 */
// TypeScript mixin pattern requires `any` for constructor type parameters (TS2545)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function withEntities<T extends new (...args: any[]) => any>(Base: T) {
  return class extends Base {
    /**
     * @internal Entity manager instance - use public accessors (things, events, relationships) instead
     */
    _entityManager: EntityManager

    // Mixin constructors must use `any[]` to accept arbitrary base class constructor args
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    constructor(...args: any[]) {
      super(...args)
      this._entityManager = new EntityManager()
    }

    get things(): ThingsStore {
      return this._entityManager.things
    }

    get events(): EventsStore {
      return this._entityManager.events
    }

    get relationships(): RelationshipsStore {
      return this._entityManager.relationships
    }

    get auditLogs(): AuditLogStore {
      return this._entityManager.auditLogs
    }

    setAuditContext(context: AuditContext): void {
      this._entityManager.setAuditContext(context)
    }

    getAuditContext(): AuditContext {
      return this._entityManager.getAuditContext()
    }

    query<T extends StorableData = StorableData>(): QueryBuilder<T> {
      return this._entityManager.query<T>()
    }
  }
}
