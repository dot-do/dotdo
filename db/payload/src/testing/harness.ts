/**
 * Payload Adapter Test Harness
 *
 * Provides mock adapter creation, operation tracking, seeding, and reset
 * functionality for testing the Payload database adapter.
 *
 * @module @dotdo/payload/testing/harness
 */

import type {
  PayloadDatabaseAdapter,
  PayloadDocument,
  PayloadCollection,
  PayloadField,
  PayloadAdapterConfig,
} from '../adapter/types'
import { slugToNounName, fieldNameToVerb } from '../adapter/types'
import type { NounData } from '../../../../types/Noun'
import type { ThingData } from '../../../../types/Thing'
import { create as createOperation } from '../adapter/operations/create'
import {
  find as findOperation,
  findOne as findOneOperation,
  type FindArgs,
  type FindOneArgs,
  type FindContext,
} from '../adapter/operations/find'
import {
  createVersion as createVersionOp,
  findVersions as findVersionsOp,
  findVersion as findVersionOp,
  restoreVersion as restoreVersionOp,
  deleteVersions as deleteVersionsOp,
  deleteAllVersions,
  updateVersion as updateVersionOp,
  type CreateVersionArgs,
  type FindVersionsArgs,
  type FindVersionArgs,
  type RestoreVersionArgs,
  type DeleteVersionsArgs,
  type VersionContext,
} from '../adapter/operations/versions'
import {
  updateOne as updateOneOperation,
  updateMany as updateManyOperation,
  type UpdateOneArgs,
  type UpdateManyArgs,
  type UpdateContext,
} from '../adapter/operations/update'
import {
  deleteOne as deleteOneOperation,
  deleteMany as deleteManyOperation,
  type DeleteOneArgs,
  type DeleteManyArgs,
  type DeleteContext,
} from '../adapter/operations/delete'
import {
  createTransactionManager,
  type Transaction,
  type Savepoint,
  type TransactionState_Internal,
  DEFAULT_TRANSACTION_TIMEOUT,
} from '../adapter/operations/transactions'
import {
  findGlobal as findGlobalOp,
  updateGlobal as updateGlobalOp,
  createGlobalVersion as createGlobalVersionOp,
  findGlobalVersions as findGlobalVersionsOp,
  restoreGlobalVersion as restoreGlobalVersionOp,
  getGlobals as getGlobalsOp,
  type FindGlobalArgs,
  type UpdateGlobalArgs,
  type CreateGlobalVersionArgs,
  type FindGlobalVersionsArgs,
  type RestoreGlobalVersionArgs,
  type GlobalContext,
  type GlobalHooks,
} from '../adapter/operations/globals'
import {
  createMigrationStore,
  registerMigrations as registerMigrationsOp,
  migrate as migrateOp,
  migrateStatus as migrateStatusOp,
  getMigrationHistory as getMigrationHistoryOp,
  migrateDown as migrateDownOp,
  migrateRefresh as migrateRefreshOp,
  migrateFresh as migrateFreshOp,
  migrateCreate as migrateCreateOp,
  getMigrationDir as getMigrationDirOp,
  setMigrationDir as setMigrationDirOp,
  getMigrationSearchPaths as getMigrationSearchPathsOp,
  setMigrationFiles as setMigrationFilesOp,
  discoverMigrations as discoverMigrationsOp,
  initSchema as initSchemaOp,
  isInTransaction as isInTransactionOp,
  setLockHeld as setLockHeldOp,
  on as onEventOp,
  setMode as setModeOp,
  setSeedFunction as setSeedFunctionOp,
  push as pushOp,
  type Migration,
  type MigrationStore,
  type MigrateOptions,
  type MigrateDownOptions,
  type MigrateFreshOptions,
  type MigrateCreateOptions,
  type PushOptions,
  type SchemaInitHooks,
  type MigrationFileInfo,
} from '../adapter/operations/migrations'

// ============================================================================
// TYPES
// ============================================================================

/**
 * Tracked adapter operation
 */
export interface AdapterOperation {
  type: 'create' | 'find' | 'findOne' | 'update' | 'delete' | 'deleteMany' | 'updateMany' | 'count' | 'createVersion' | 'findVersions' | 'findVersion' | 'restoreVersion' | 'deleteVersions' | 'migrate' | 'migrateDown'
  collection: string
  data?: unknown
  where?: unknown
  id?: string
  error?: string
  timestamp: number
}

/**
 * Seed data structure - collection name to array of documents
 */
export type SeedData = Record<string, Array<Record<string, unknown>>>

/**
 * Configuration for creating a test harness
 */
export interface PayloadAdapterHarnessConfig {
  /** dotdo namespace URL */
  namespace?: string
  /** Optional branch context */
  branch?: string
  /** Initial seed data */
  seed?: SeedData
  /** Reset behavior: 'clear' removes all data, 'restore-seed' restores to seed state */
  resetBehavior?: 'clear' | 'restore-seed'
}

/**
 * Simple in-memory ThingsStore for testing
 */
export interface ThingsStore {
  get(id: string): ThingData | undefined
  list(options?: { type?: string }): ThingData[]
  create(data: Partial<ThingData> & { $id: string; $type: string }): ThingData
  update(id: string, data: Partial<ThingData>): ThingData | undefined
  delete(id: string): boolean
  clear(): void
}

/**
 * Simple in-memory RelationshipsStore for testing
 */
export interface RelationshipsStore {
  add(rel: { from: string; to: string; verb: string; data?: Record<string, unknown> }): void
  list(options?: { from?: string; to?: string; verb?: string }): Array<{
    from: string
    to: string
    verb: string
    data?: Record<string, unknown>
  }>
  remove(from: string, to: string, verb: string): boolean
  removeAll(from: string, verb?: string): number
  clear(): void
}

/**
 * Simple in-memory NounsStore for testing
 */
export interface NounsStore {
  get(noun: string): NounData | undefined
  set(noun: string, data: NounData): void
  list(): NounData[]
  clear(): void
}

/**
 * The test harness result
 */
export interface PayloadAdapterHarness {
  /** The mock Payload adapter instance */
  adapter: MockPayloadAdapter
  /** The underlying ThingsStore */
  things: ThingsStore
  /** The relationships store */
  relationships: RelationshipsStore
  /** The nouns store */
  nouns: NounsStore
  /** All tracked operations */
  operations: AdapterOperation[]
  /** The harness configuration */
  config: PayloadAdapterHarnessConfig
  /** Reset harness state */
  reset(options?: { hard?: boolean }): void
}

// ============================================================================
// MOCK STORES
// ============================================================================

function createThingsStore(): ThingsStore {
  const store = new Map<string, ThingData>()

  return {
    get(id: string): ThingData | undefined {
      return store.get(id)
    },

    list(options?: { type?: string }): ThingData[] {
      const all = Array.from(store.values())
      if (options?.type) {
        return all.filter((t) => t.$type === options.type)
      }
      return all
    },

    create(data: Partial<ThingData> & { $id: string; $type: string }): ThingData {
      const now = new Date()
      const thing: ThingData = {
        $id: data.$id,
        $type: data.$type,
        name: data.name,
        data: data.data,
        meta: data.meta,
        visibility: data.visibility,
        createdAt: data.createdAt ?? now,
        updatedAt: data.updatedAt ?? now,
      }
      store.set(data.$id, thing)
      return thing
    },

    update(id: string, data: Partial<ThingData>): ThingData | undefined {
      const existing = store.get(id)
      if (!existing) return undefined

      const updated: ThingData = {
        ...existing,
        ...data,
        $id: existing.$id,
        $type: existing.$type,
        updatedAt: new Date(),
      }
      store.set(id, updated)
      return updated
    },

    delete(id: string): boolean {
      return store.delete(id)
    },

    clear(): void {
      store.clear()
    },
  }
}

function createRelationshipsStore(): RelationshipsStore {
  const store: Array<{
    from: string
    to: string
    verb: string
    data?: Record<string, unknown>
  }> = []

  return {
    add(rel) {
      store.push({ ...rel })
    },

    list(options) {
      return store.filter((r) => {
        if (options?.from && r.from !== options.from) return false
        if (options?.to && r.to !== options.to) return false
        if (options?.verb && r.verb !== options.verb) return false
        return true
      })
    },

    remove(from, to, verb) {
      const idx = store.findIndex((r) => r.from === from && r.to === to && r.verb === verb)
      if (idx >= 0) {
        store.splice(idx, 1)
        return true
      }
      return false
    },

    removeAll(from, verb?) {
      let removed = 0
      for (let i = store.length - 1; i >= 0; i--) {
        if (store[i].from === from && (!verb || store[i].verb === verb)) {
          store.splice(i, 1)
          removed++
        }
      }
      return removed
    },

    clear() {
      store.length = 0
    },
  }
}

function createNounsStore(): NounsStore {
  const store = new Map<string, NounData>()

  return {
    get(noun: string): NounData | undefined {
      return store.get(noun)
    },

    set(noun: string, data: NounData): void {
      store.set(noun, data)
    },

    list(): NounData[] {
      return Array.from(store.values())
    },

    clear(): void {
      store.clear()
    },
  }
}

// ============================================================================
// MOCK ADAPTER
// ============================================================================

/**
 * Hooks for adapter operations
 */
export interface AdapterHooks {
  beforeCreate?: (args: { collection: string; data: Record<string, unknown>; operation: string }) => Promise<Record<string, unknown>>
  afterCreate?: (args: { collection: string; doc: Record<string, unknown> }) => Promise<void>
}

// ============================================================================
// DEFAULT SCHEMA DEFINITIONS
// ============================================================================

/**
 * Default schema for posts collection (used in tests)
 */
const postsSchema: PayloadField[] = [
  { type: 'text', name: 'title', required: true },
  { type: 'text', name: 'slug', required: true },
  { type: 'richText', name: 'content' },
  { type: 'textarea', name: 'excerpt' },
  { type: 'date', name: 'publishedAt' },
  { type: 'number', name: 'views' },
  { type: 'checkbox', name: 'featured' },
  { type: 'select', name: 'status', options: ['draft', 'published', 'archived'] },
  { type: 'relationship', name: 'author', relationTo: 'users' },
  { type: 'relationship', name: 'categories', relationTo: 'categories', hasMany: true },
  { type: 'upload', name: 'featuredImage', relationTo: 'media' },
  {
    type: 'array',
    name: 'tags',
    fields: [{ type: 'text', name: 'tag' }],
  },
  {
    type: 'group',
    name: 'metadata',
    fields: [
      { type: 'text', name: 'seoTitle' },
      { type: 'textarea', name: 'seoDescription' },
    ],
  },
  { type: 'blocks', name: 'layout' },
  // Polymorphic relationship for parent field
  { type: 'relationship', name: 'parent', relationTo: ['pages', 'posts'] },
  // Related posts (same collection relationship)
  { type: 'relationship', name: 'relatedPosts', relationTo: 'posts', hasMany: true },
]

/**
 * Default schema for articles collection
 */
const articlesSchema: PayloadField[] = [
  { type: 'text', name: 'title', required: true },
  { type: 'text', name: 'slug', required: true },
  { type: 'richText', name: 'body' },
]

/**
 * Default schema for users collection
 */
const usersSchema: PayloadField[] = [
  { type: 'text', name: 'name', required: true },
  { type: 'email', name: 'email', required: true },
  { type: 'relationship', name: 'organization', relationTo: 'organizations' },
  { type: 'relationship', name: 'manager', relationTo: 'users' },
  { type: 'relationship', name: 'team', relationTo: 'users', hasMany: true },
]

/**
 * Default schema for organizations collection
 */
const organizationsSchema: PayloadField[] = [
  { type: 'text', name: 'name', required: true },
  { type: 'text', name: 'slug', required: true },
]

/**
 * Default schema for categories collection
 */
const categoriesSchema: PayloadField[] = [
  { type: 'text', name: 'name', required: true },
  { type: 'text', name: 'slug', required: true },
  { type: 'relationship', name: 'parent', relationTo: 'categories' },
]

/**
 * Default schema for pages collection (with polymorphic relationships)
 */
const pagesSchema: PayloadField[] = [
  { type: 'text', name: 'title', required: true },
  { type: 'text', name: 'slug', required: true },
  { type: 'relationship', name: 'content', relationTo: ['posts', 'categories', 'media'] },
  { type: 'relationship', name: 'items', relationTo: ['posts', 'categories'], hasMany: true },
]

/**
 * Default schema for media collection
 */
const mediaSchema: PayloadField[] = [
  { type: 'text', name: 'filename', required: true },
  { type: 'text', name: 'mimeType' },
  { type: 'text', name: 'url' },
  { type: 'number', name: 'filesize' },
  { type: 'number', name: 'width' },
  { type: 'number', name: 'height' },
  { type: 'text', name: 'alt' },
]

/**
 * Default schema for comments collection
 */
const commentsSchema: PayloadField[] = [
  { type: 'text', name: 'body', required: true },
  { type: 'relationship', name: 'author', relationTo: 'users' },
  { type: 'relationship', name: 'post', relationTo: 'posts' },
  { type: 'relationship', name: 'parent', relationTo: 'comments' },
  { type: 'relationship', name: 'replies', relationTo: 'comments', hasMany: true },
]

/**
 * Schema registry for collections
 */
const collectionSchemas: Record<string, PayloadField[]> = {
  posts: postsSchema,
  articles: articlesSchema,
  users: usersSchema,
  organizations: organizationsSchema,
  categories: categoriesSchema,
  pages: pagesSchema,
  media: mediaSchema,
  comments: commentsSchema,
}

/**
 * Get schema for a collection, falls back to empty array
 */
function getCollectionSchema(collection: string): PayloadField[] {
  return collectionSchemas[collection] || []
}

/**
 * Mock Payload adapter for testing
 */
export interface MockPayloadAdapter extends PayloadDatabaseAdapter {
  /** In-memory document storage by collection */
  _collections: Map<string, Map<string, PayloadDocument>>
  /** Hooks for adapter operations */
  hooks?: AdapterHooks
  /** Active transaction if any */
  activeTransaction?: Transaction
  /** Begin a new transaction */
  beginTransaction(options?: { timeout?: number }): Promise<Transaction>
  /** Commit the active transaction */
  commitTransaction(tx: Transaction): Promise<void>
  /** Rollback the active transaction */
  rollbackTransaction(tx: Transaction): Promise<void>
  /** Execute a callback within a transaction */
  transaction<T>(callback: (tx: Transaction) => Promise<T>): Promise<T>
  /** Create a savepoint within a transaction */
  savepoint(tx: Transaction, name: string): Promise<Savepoint>
  /** Rollback to a savepoint */
  rollbackToSavepoint(tx: Transaction, sp: Savepoint | string): Promise<void>
  /** Release a savepoint */
  releaseSavepoint(tx: Transaction, sp: Savepoint | string): Promise<void>
}

function createMockAdapter(
  config: PayloadAdapterHarnessConfig,
  things: ThingsStore,
  relationships: RelationshipsStore,
  nouns: NounsStore,
  operations: AdapterOperation[]
): MockPayloadAdapter {
  const collections = new Map<string, Map<string, PayloadDocument>>()
  const txManager = createTransactionManager()

  const trackOperation = (
    type: AdapterOperation['type'],
    collection: string,
    options?: { data?: unknown; where?: unknown; id?: string; error?: string }
  ): void => {
    operations.push({
      type,
      collection,
      data: options?.data,
      where: options?.where,
      timestamp: Date.now(),
      error: options?.error,
    })
  }

  const getCollection = (name: string): Map<string, PayloadDocument> => {
    if (!collections.has(name)) {
      collections.set(name, new Map())
    }
    return collections.get(name)!
  }

  const adapter: MockPayloadAdapter = {
    _collections: collections,

    // Lifecycle
    async init(): Promise<void> {},
    async connect(): Promise<void> {},
    async disconnect(): Promise<void> {},

    // Collection sync
    async syncCollection(collection: PayloadCollection): Promise<NounData> {
      const noun: NounData = {
        noun: collection.labels?.singular ?? collection.slug,
        plural: collection.labels?.plural ?? collection.slug + 's',
        description: collection.admin?.description,
      }
      nouns.set(noun.noun, noun)
      return noun
    },

    async syncDocument(collection: string, doc: PayloadDocument): Promise<ThingData> {
      const thing = this.documentToThing(collection, doc)
      things.create(thing)
      return thing
    },

    async getCollections(): Promise<PayloadCollection[]> {
      return Array.from(collections.keys()).map((slug) => ({
        slug,
        fields: [],
      }))
    },

    // Document CRUD
    async findDocument(collection: string, id: string): Promise<PayloadDocument | null> {
      trackOperation('findOne', collection, { id })
      const col = getCollection(collection)
      return col.get(id) ?? null
    },

    async findDocuments(collection: string, query?: {
      where?: Record<string, unknown>
      limit?: number
      page?: number
      sort?: string
    }): Promise<{
      docs: PayloadDocument[]
      totalDocs: number
      hasNextPage: boolean
      hasPrevPage: boolean
      page: number
      totalPages: number
    }> {
      trackOperation('find', collection, { where: query?.where })
      const col = getCollection(collection)
      let docs = Array.from(col.values())

      // Apply where filters
      if (query?.where) {
        docs = docs.filter((doc) => {
          for (const [key, value] of Object.entries(query.where!)) {
            if (doc[key] !== value) return false
          }
          return true
        })
      }

      // Apply sorting
      if (query?.sort) {
        const sortKey = query.sort.startsWith('-') ? query.sort.slice(1) : query.sort
        const sortDir = query.sort.startsWith('-') ? -1 : 1
        docs.sort((a, b) => {
          const aVal = a[sortKey]
          const bVal = b[sortKey]
          if (typeof aVal === 'string' && typeof bVal === 'string') {
            return aVal.localeCompare(bVal) * sortDir
          }
          if (typeof aVal === 'number' && typeof bVal === 'number') {
            return (aVal - bVal) * sortDir
          }
          return 0
        })
      }

      const totalDocs = docs.length
      const page = query?.page ?? 1
      const limit = query?.limit ?? 10
      const totalPages = Math.ceil(totalDocs / limit)
      const hasNextPage = page < totalPages
      const hasPrevPage = page > 1

      // Apply pagination
      const start = (page - 1) * limit
      docs = docs.slice(start, start + limit)

      return { docs, totalDocs, hasNextPage, hasPrevPage, page, totalPages }
    },

    async createDocument(collection: string, data: Record<string, unknown>): Promise<PayloadDocument> {
      const id = data.id as string ?? crypto.randomUUID()
      const now = new Date().toISOString()
      const doc: PayloadDocument = {
        id,
        createdAt: now,
        updatedAt: now,
        ...data,
      }
      trackOperation('create', collection, { data })
      const col = getCollection(collection)
      col.set(id, doc)

      // Sync to things store
      const thing = this.documentToThing(collection, doc)
      things.create(thing)

      return doc
    },

    async updateDocument(collection: string, id: string, data: Record<string, unknown>): Promise<PayloadDocument> {
      const col = getCollection(collection)
      const existing = col.get(id)

      if (!existing) {
        trackOperation('update', collection, { data, error: `Document ${id} not found` })
        throw new Error(`Document ${id} not found in collection ${collection}`)
      }

      const now = new Date().toISOString()
      const updated: PayloadDocument = {
        ...existing,
        ...data,
        id,
        updatedAt: now,
      }
      trackOperation('update', collection, { data })
      col.set(id, updated)

      // Sync to things store
      const thingId = `${config.namespace ?? 'https://test.do'}/${collection}/${id}`
      things.update(thingId, { data: data as Record<string, unknown> })

      return updated
    },

    async deleteDocument(collection: string, id: string): Promise<PayloadDocument> {
      const col = getCollection(collection)
      const existing = col.get(id)

      if (!existing) {
        trackOperation('delete', collection, { error: `Document ${id} not found` })
        throw new Error(`Document ${id} not found in collection ${collection}`)
      }

      trackOperation('delete', collection)
      col.delete(id)

      // Sync to things store
      const thingId = `${config.namespace ?? 'https://test.do'}/${collection}/${id}`
      things.delete(thingId)

      return existing
    },

    // Relationships
    async resolveRelationship(
      collection: string,
      docId: string,
      fieldName: string
    ): Promise<PayloadDocument | PayloadDocument[] | null> {
      const doc = await this.findDocument(collection, docId)
      if (!doc) return null

      const fieldValue = doc[fieldName]
      if (!fieldValue) return null

      // For now, just return the raw value
      return null
    },

    async syncRelationships(collection: string, doc: PayloadDocument): Promise<void> {
      // Would iterate over relationship fields and sync to relationships store
    },

    // Type conversion
    collectionToNoun(collection: PayloadCollection): NounData {
      return {
        noun: collection.labels?.singular ?? collection.slug,
        plural: collection.labels?.plural ?? collection.slug + 's',
        description: collection.admin?.description,
      }
    },

    documentToThing(collection: string, doc: PayloadDocument): ThingData {
      const namespace = config.namespace ?? 'https://test.do'
      const $id = `${namespace}/${collection}/${doc.id}`
      const $type = `${namespace}/${collection}`

      // Extract system fields only, keep all data fields (including title)
      const { id, createdAt, updatedAt, _status, ...rest } = doc

      // Get name from title or name field for display purposes
      const name = (rest.title as string) ?? (rest.name as string) ?? undefined

      return {
        $id,
        $type,
        name,
        data: Object.keys(rest).length > 0 ? rest as Record<string, unknown> : undefined,
        visibility: _status === 'published' ? 'public' : 'user',
        createdAt: createdAt ? new Date(createdAt) : new Date(),
        updatedAt: updatedAt ? new Date(updatedAt) : new Date(),
      }
    },

    fieldToData(field: PayloadField, value: unknown): unknown {
      switch (field.type) {
        case 'text':
        case 'textarea':
        case 'email':
        case 'code':
        case 'richText':
          return String(value ?? '')
        case 'number':
          return Number(value ?? 0)
        case 'checkbox':
          return Boolean(value)
        case 'date':
          return value ? new Date(value as string) : null
        default:
          return value
      }
    },

    // Transaction support
    get activeTransaction() {
      return txManager.activeTransaction
    },

    async beginTransaction(options?: { timeout?: number }): Promise<Transaction> {
      return txManager.beginTransaction(options)
    },

    async commitTransaction(tx: Transaction): Promise<void> {
      const applyOperations = async (state: TransactionState_Internal) => {
        const namespace = config.namespace ?? 'https://test.do'

        // Apply pending things to the real store
        for (const [id, thing] of state.pendingThings) {
          things.create(thing)
        }

        // Apply pending relationships to the real store
        for (const rel of state.pendingRelationships) {
          if (rel.action === 'add') {
            relationships.add({
              from: rel.from,
              to: rel.to,
              verb: rel.verb,
              data: rel.data,
            })
          } else if (rel.action === 'remove') {
            relationships.remove(rel.from, rel.to, rel.verb)
          }
        }

        // Apply pending collection docs to the real collections
        for (const [collectionName, docs] of state.pendingCollectionDocs) {
          const col = getCollection(collectionName)
          for (const [id, doc] of docs) {
            if (doc.__deleted) {
              col.delete(id)
              const thingId = `${namespace}/${collectionName}/${id}`
              things.delete(thingId)
            } else {
              col.set(id, doc)
            }
          }
        }
      }

      return txManager.commitTransaction(tx, applyOperations)
    },

    async rollbackTransaction(tx: Transaction): Promise<void> {
      return txManager.rollbackTransaction(tx)
    },

    async transaction<T>(callback: (tx: Transaction) => Promise<T>): Promise<T> {
      const applyOperations = async (state: TransactionState_Internal) => {
        const namespace = config.namespace ?? 'https://test.do'

        // Apply pending things to the real store
        for (const [id, thing] of state.pendingThings) {
          things.create(thing)
        }

        // Apply pending relationships to the real store
        for (const rel of state.pendingRelationships) {
          if (rel.action === 'add') {
            relationships.add({
              from: rel.from,
              to: rel.to,
              verb: rel.verb,
              data: rel.data,
            })
          } else if (rel.action === 'remove') {
            relationships.remove(rel.from, rel.to, rel.verb)
          }
        }

        // Apply pending collection docs to the real collections
        for (const [collectionName, docs] of state.pendingCollectionDocs) {
          const col = getCollection(collectionName)
          for (const [id, doc] of docs) {
            if (doc.__deleted) {
              col.delete(id)
              const thingId = `${namespace}/${collectionName}/${id}`
              things.delete(thingId)
            } else {
              col.set(id, doc)
            }
          }
        }
      }

      return txManager.transaction(callback, applyOperations)
    },

    async savepoint(tx: Transaction, name: string): Promise<Savepoint> {
      return txManager.savepoint(tx, name)
    },

    async rollbackToSavepoint(tx: Transaction, sp: Savepoint | string): Promise<void> {
      return txManager.rollbackToSavepoint(tx, sp)
    },

    async releaseSavepoint(tx: Transaction, sp: Savepoint | string): Promise<void> {
      return txManager.releaseSavepoint(tx, sp)
    },
  }

  // Alias methods to match Payload Local API style
  const adapterWithAliases = adapter as MockPayloadAdapter & {
    create: (args: { collection: string; data: Record<string, unknown>; transaction?: Transaction }) => Promise<PayloadDocument>
    find: (args: { collection: string; where?: Record<string, unknown>; limit?: number; page?: number; sort?: string; depth?: number }) => Promise<{ docs: Record<string, unknown>[]; totalDocs: number; hasNextPage: boolean; hasPrevPage: boolean; page: number; totalPages: number; limit: number }>
    findOne: (args: { collection: string; id?: string; where?: Record<string, unknown>; depth?: number; transaction?: Transaction }) => Promise<Record<string, unknown> | null>
    update: (args: { collection: string; id: string; data: Record<string, unknown> }) => Promise<PayloadDocument>
    updateOne: (args: { collection: string; id: string; data: Record<string, unknown>; transaction?: Transaction }) => Promise<PayloadDocument>
    updateMany: (args: { collection: string; where?: Record<string, unknown>; data: Record<string, unknown> }) => Promise<{ updatedCount: number }>
    delete: (args: { collection: string; id: string }) => Promise<PayloadDocument>
    deleteOne: (args: { collection: string; id: string; transaction?: Transaction }) => Promise<PayloadDocument>
    deleteMany: (args: { collection: string; where?: Record<string, unknown> }) => Promise<{ deletedCount: number }>
    count: (args: { collection: string; where?: Record<string, unknown> }) => Promise<{ totalDocs: number }>
    createVersion: (args: CreateVersionArgs) => Promise<any>
    findVersions: (args: FindVersionsArgs) => Promise<any>
    findVersion: (args: FindVersionArgs) => Promise<any>
    restoreVersion: (args: RestoreVersionArgs) => Promise<any>
    deleteVersions: (args: DeleteVersionsArgs) => Promise<void>
    updateVersion: (args: any) => Promise<never>
    findGlobal: (args: FindGlobalArgs) => Promise<Record<string, unknown>>
    updateGlobal: (args: UpdateGlobalArgs) => Promise<Record<string, unknown>>
    createGlobalVersion: (args: CreateGlobalVersionArgs) => Promise<any>
    findGlobalVersions: (args: FindGlobalVersionsArgs) => Promise<any>
    restoreGlobalVersion: (args: RestoreGlobalVersionArgs) => Promise<Record<string, unknown>>
    getGlobals: () => Promise<Array<{ slug: string } & Record<string, unknown>>>
    hooks?: any & GlobalHooks
  }

  // Use the createOperation function for create
  adapterWithAliases.create = async (args: { collection: string; data: Record<string, unknown>; transaction?: Transaction }) => {
    const namespace = config.namespace ?? 'https://test.do'
    const { transaction: tx } = args

    // Validate transaction if provided
    if (tx && !txManager.isValidTransaction(tx)) {
      throw new Error('Cannot create: transaction is invalid, expired, or committed')
    }

    // Get fields schema for the collection (for now, use postFields as default schema)
    // In real implementation, this would be fetched from collection config
    const schema = getCollectionSchema(args.collection)

    // Generate ID if not provided
    const id = (args.data.id as string) || crypto.randomUUID()
    const now = new Date()
    const docWithTimestamps: PayloadDocument = {
      ...args.data,
      id,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    }

    // Track the operation
    trackOperation('create', args.collection, { data: args.data })

    // If within transaction, store in pending state
    if (tx && txManager.isValidTransaction(tx)) {
      // Store pending document
      txManager.addPendingCollectionDoc(args.collection, id, docWithTimestamps)

      // Create pending Thing
      const thingId = `${namespace}/${args.collection}/${id}`
      const thingData = {
        $id: thingId,
        $type: `${namespace}/${args.collection}`,
        name: (docWithTimestamps.title as string) ?? (docWithTimestamps.name as string) ?? undefined,
        data: (() => {
          const { id: _id, createdAt, updatedAt, _status, ...rest } = docWithTimestamps
          return Object.keys(rest).length > 0 ? rest as Record<string, unknown> : undefined
        })(),
        createdAt: now,
        updatedAt: now,
      }
      txManager.addPendingThing(thingId, thingData)

      // Record pending relationships
      if (schema) {
        const fromThingId = thingId
        for (const field of schema) {
          const value = docWithTimestamps[field.name]
          if (value == null) continue

          if (field.type === 'relationship' || field.type === 'upload') {
            const verb = 'has' + field.name.charAt(0).toUpperCase() + field.name.slice(1)
            const relationTo = field.relationTo

            if (Array.isArray(relationTo)) {
              // Polymorphic relationship
              if (typeof value === 'object' && value !== null && 'relationTo' in value && 'value' in value) {
                const polyValue = value as { relationTo: string; value: unknown }
                const toThingId = `${namespace}/${polyValue.relationTo}/${String(polyValue.value)}`
                txManager.addPendingRelationship({
                  action: 'add',
                  from: fromThingId,
                  to: toThingId,
                  verb,
                  data: { relationTo: polyValue.relationTo },
                })
              }
            } else if (field.hasMany && Array.isArray(value)) {
              for (const relatedId of value) {
                const toCollection = relationTo || 'unknown'
                const toThingId = `${namespace}/${toCollection}/${String(relatedId)}`
                txManager.addPendingRelationship({
                  action: 'add',
                  from: fromThingId,
                  to: toThingId,
                  verb,
                })
              }
            } else {
              const toCollection = relationTo || 'unknown'
              const toThingId = `${namespace}/${toCollection}/${String(value)}`
              txManager.addPendingRelationship({
                action: 'add',
                from: fromThingId,
                to: toThingId,
                verb,
              })
            }
          }
        }
      }

      // Record operation in transaction
      txManager.recordOperation({
        type: 'create',
        collection: args.collection,
        id,
        data: docWithTimestamps,
        timestamp: Date.now(),
      })

      return docWithTimestamps
    }

    // Not in transaction - use original flow
    // Build the context for create operation
    const ctx = {
      namespace,
      things,
      relationships,
      nouns,
      schema,
      hooks: adapterWithAliases.hooks,
    }

    // Call the create operation
    const doc = await createOperation(args, ctx)

    // Store in collections map
    const col = getCollection(args.collection)
    col.set(doc.id, doc)

    return doc
  }

  // Build find context for find operations
  const buildFindContext = (): FindContext => {
    const namespace = config.namespace ?? 'https://test.do'
    // Build schemas map
    const schemas = new Map<string, PayloadField[]>()
    for (const [collection, schema] of Object.entries(collectionSchemas)) {
      schemas.set(collection, schema)
    }
    return {
      namespace,
      things,
      relationships,
      schema: undefined,
      schemas,
    }
  }

  adapterWithAliases.find = async (args: {
    collection: string
    where?: Record<string, unknown>
    limit?: number
    page?: number
    sort?: string
    depth?: number
  }) => {
    trackOperation('find', args.collection, { where: args.where })

    const ctx = buildFindContext()
    ctx.schema = getCollectionSchema(args.collection)

    const result = await findOperation({
      collection: args.collection,
      where: args.where as any,
      limit: args.limit,
      page: args.page,
      sort: args.sort,
      depth: args.depth,
    }, ctx)

    return result
  }

  adapterWithAliases.findOne = async (args: { collection: string; id?: string; where?: Record<string, unknown>; depth?: number; transaction?: Transaction }) => {
    const { transaction: tx } = args
    trackOperation('findOne', args.collection, { id: args.id, where: args.where })

    // If within a transaction, check pending state first
    if (tx && txManager.isValidTransaction(tx) && args.id) {
      // Check if document was created/updated in this transaction
      const pendingDoc = txManager.getPendingCollectionDoc(args.collection, args.id)
      if (pendingDoc) {
        if (pendingDoc.__deleted) {
          return null
        }
        return pendingDoc as Record<string, unknown>
      }
    }

    const ctx = buildFindContext()
    ctx.schema = getCollectionSchema(args.collection)

    const result = await findOneOperation({
      collection: args.collection,
      id: args.id,
      where: args.where as any,
      depth: args.depth,
    }, ctx)

    return result
  }

  adapterWithAliases.update = async (args: { collection: string; id: string; data: Record<string, unknown> }) => {
    return adapter.updateDocument(args.collection, args.id, args.data)
  }

  adapterWithAliases.delete = async (args: { collection: string; id: string }) => {
    return adapter.deleteDocument(args.collection, args.id)
  }

  adapterWithAliases.count = async (args: { collection: string; where?: Record<string, unknown> }) => {
    trackOperation('count', args.collection, { where: args.where })
    const result = await adapter.findDocuments(args.collection, { where: args.where })
    return { totalDocs: result.totalDocs }
  }

  // Build update/delete context helper
  const buildUpdateDeleteContext = (): UpdateContext & DeleteContext => {
    const namespace = config.namespace ?? 'https://test.do'
    return {
      namespace,
      things,
      relationships,
      nouns,
      schema: undefined,
      findDocument: async (collection: string, id: string) => {
        const col = getCollection(collection)
        return col.get(id) ?? null
      },
      findDocuments: async (collection: string, query?: { where?: Record<string, unknown> }) => {
        const col = getCollection(collection)
        let docs = Array.from(col.values())

        // Apply where filters
        if (query?.where) {
          docs = docs.filter((doc) => {
            for (const [key, value] of Object.entries(query.where!)) {
              // Handle nested filter objects like { status: { equals: 'draft' } }
              if (typeof value === 'object' && value !== null) {
                const filterObj = value as Record<string, unknown>
                if ('equals' in filterObj) {
                  if (doc[key] !== filterObj.equals) return false
                }
              } else {
                if (doc[key] !== value) return false
              }
            }
            return true
          })
        }

        return { docs }
      },
      deleteFromCollection: (collection: string, id: string) => {
        const col = getCollection(collection)
        col.delete(id)
      },
      hooks: adapterWithAliases.hooks,
    }
  }

  // updateOne operation
  adapterWithAliases.updateOne = async (args: { collection: string; id: string; data: Record<string, unknown>; transaction?: Transaction }) => {
    const namespace = config.namespace ?? 'https://test.do'
    const { transaction: tx } = args

    // Validate transaction if provided
    if (tx && !txManager.isValidTransaction(tx)) {
      throw new Error('Cannot update: transaction is invalid, expired, or committed')
    }

    const schema = getCollectionSchema(args.collection)

    // Track the operation
    trackOperation('update', args.collection, { data: args.data, id: args.id })

    // If within transaction, update pending state
    if (tx && txManager.isValidTransaction(tx)) {
      // Get existing document (check pending first, then committed)
      let existingDoc = txManager.getPendingCollectionDoc(args.collection, args.id)
      if (!existingDoc || existingDoc.__deleted) {
        const col = getCollection(args.collection)
        existingDoc = col.get(args.id)
      }

      if (!existingDoc) {
        throw new Error(`Document with id '${args.id}' not found in collection '${args.collection}'`)
      }

      // Merge data with existing document
      const now = new Date()
      const updatedDoc: PayloadDocument = {
        ...existingDoc,
        ...args.data,
        id: args.id,
        updatedAt: now.toISOString(),
      }

      // Store pending updated document
      txManager.addPendingCollectionDoc(args.collection, args.id, updatedDoc)

      // Update pending Thing
      const thingId = `${namespace}/${args.collection}/${args.id}`
      const thingData = {
        $id: thingId,
        $type: `${namespace}/${args.collection}`,
        name: (updatedDoc.title as string) ?? (updatedDoc.name as string) ?? undefined,
        data: (() => {
          const { id: _id, createdAt, updatedAt, _status, ...rest } = updatedDoc
          return Object.keys(rest).length > 0 ? rest as Record<string, unknown> : undefined
        })(),
        createdAt: existingDoc.createdAt ? new Date(existingDoc.createdAt as string) : now,
        updatedAt: now,
      }
      txManager.addPendingThing(thingId, thingData)

      // Record operation in transaction
      txManager.recordOperation({
        type: 'update',
        collection: args.collection,
        id: args.id,
        data: updatedDoc,
        previousData: existingDoc,
        timestamp: Date.now(),
      })

      return updatedDoc
    }

    // Not in transaction - use original flow
    const ctx = buildUpdateDeleteContext()
    ctx.schema = schema

    // Call the update operation
    const doc = await updateOneOperation({
      collection: args.collection,
      id: args.id,
      data: args.data,
    }, ctx)

    // Update in collections map
    const col = getCollection(args.collection)
    col.set(doc.id, doc)

    return doc
  }

  // updateMany operation
  adapterWithAliases.updateMany = async (args: { collection: string; where?: Record<string, unknown>; data: Record<string, unknown> }) => {
    const namespace = config.namespace ?? 'https://test.do'
    const schema = getCollectionSchema(args.collection)
    const ctx = buildUpdateDeleteContext()
    ctx.schema = schema

    // Track the operation
    trackOperation('updateMany' as any, args.collection, { data: args.data, where: args.where })

    // Call the updateMany operation
    const result = await updateManyOperation({
      collection: args.collection,
      where: args.where,
      data: args.data,
    }, ctx)

    return result
  }

  // deleteOne operation
  adapterWithAliases.deleteOne = async (args: { collection: string; id: string; transaction?: Transaction }) => {
    const namespace = config.namespace ?? 'https://test.do'
    const { transaction: tx } = args

    // Validate transaction if provided
    if (tx && !txManager.isValidTransaction(tx)) {
      throw new Error('Cannot delete: transaction is invalid, expired, or committed')
    }

    const schema = getCollectionSchema(args.collection)

    // Track the operation
    trackOperation('delete', args.collection, { id: args.id })

    // If within transaction, mark as deleted in pending state
    if (tx && txManager.isValidTransaction(tx)) {
      // Get existing document (check pending first, then committed)
      let existingDoc = txManager.getPendingCollectionDoc(args.collection, args.id)
      if (!existingDoc || existingDoc.__deleted) {
        const col = getCollection(args.collection)
        existingDoc = col.get(args.id)
      }

      if (!existingDoc) {
        throw new Error(`Document with id '${args.id}' not found in collection '${args.collection}'`)
      }

      // Mark as deleted in pending state
      txManager.markPendingDeleted(args.collection, args.id)

      // Record operation in transaction
      txManager.recordOperation({
        type: 'delete',
        collection: args.collection,
        id: args.id,
        previousData: existingDoc,
        timestamp: Date.now(),
      })

      return existingDoc
    }

    // Not in transaction - use original flow
    const ctx = buildUpdateDeleteContext()
    ctx.schema = schema

    // Call the delete operation
    const doc = await deleteOneOperation({
      collection: args.collection,
      id: args.id,
    }, ctx)

    return doc
  }

  // deleteMany operation
  adapterWithAliases.deleteMany = async (args: { collection: string; where?: Record<string, unknown> }) => {
    const namespace = config.namespace ?? 'https://test.do'
    const schema = getCollectionSchema(args.collection)
    const ctx = buildUpdateDeleteContext()
    ctx.schema = schema

    // Track the operation
    trackOperation('deleteMany' as any, args.collection, { where: args.where })

    // Call the deleteMany operation
    const result = await deleteManyOperation({
      collection: args.collection,
      where: args.where,
    }, ctx)

    return result
  }

  // Build version context for versioning operations
  const buildVersionContext = (): VersionContext => {
    const namespace = config.namespace ?? 'https://test.do'
    return {
      namespace,
      things,
      getDocument: async (collection: string, id: string) => {
        const col = getCollection(collection)
        return col.get(id) ?? null
      },
      updateDocument: async (collection: string, id: string, data: Record<string, unknown>) => {
        return adapter.updateDocument(collection, id, data)
      },
      deleteDocument: async (collection: string, id: string) => {
        return adapter.deleteDocument(collection, id)
      },
    }
  }

  // Versioning operations
  adapterWithAliases.createVersion = async (args: CreateVersionArgs) => {
    trackOperation('createVersion' as any, args.collection, { id: args.id, data: args })
    const ctx = buildVersionContext()
    return createVersionOp(args, ctx)
  }

  adapterWithAliases.findVersions = async (args: FindVersionsArgs) => {
    trackOperation('findVersions' as any, args.collection, { id: args.id, where: args.where })
    const ctx = buildVersionContext()
    return findVersionsOp(args, ctx)
  }

  adapterWithAliases.findVersion = async (args: FindVersionArgs) => {
    trackOperation('findVersion' as any, args.collection, { id: args.id })
    const ctx = buildVersionContext()
    return findVersionOp(args, ctx)
  }

  adapterWithAliases.restoreVersion = async (args: RestoreVersionArgs) => {
    trackOperation('restoreVersion' as any, args.collection, { id: args.id })
    const ctx = buildVersionContext()
    return restoreVersionOp(args, ctx)
  }

  adapterWithAliases.deleteVersions = async (args: DeleteVersionsArgs) => {
    trackOperation('deleteVersions' as any, args.collection, { id: args.id })
    const ctx = buildVersionContext()
    return deleteVersionsOp(args, ctx)
  }

  adapterWithAliases.updateVersion = async () => {
    return updateVersionOp()
  }

  // Build global context for globals operations
  const buildGlobalContext = (): GlobalContext => {
    const namespace = config.namespace ?? 'https://test.do'
    // Build schemas map
    const schemas = new Map<string, PayloadField[]>()
    for (const [collection, schema] of Object.entries(collectionSchemas)) {
      schemas.set(collection, schema)
    }
    return {
      namespace,
      things,
      relationships,
      schemas,
      hooks: adapterWithAliases.hooks,
      getDocument: async (collection: string, id: string) => {
        const col = getCollection(collection)
        return col.get(id) ?? null
      },
    }
  }

  // Globals operations
  adapterWithAliases.findGlobal = async (args: FindGlobalArgs) => {
    // Track the operation with a custom type
    operations.push({
      type: 'findGlobal' as any,
      collection: args.slug,
      timestamp: Date.now(),
    })
    const ctx = buildGlobalContext()
    return findGlobalOp(args, ctx)
  }

  adapterWithAliases.updateGlobal = async (args: UpdateGlobalArgs) => {
    // Track the operation with a custom type
    operations.push({
      type: 'updateGlobal' as any,
      collection: args.slug,
      data: args.data,
      timestamp: Date.now(),
    })
    const ctx = buildGlobalContext()
    return updateGlobalOp(args, ctx)
  }

  adapterWithAliases.createGlobalVersion = async (args: CreateGlobalVersionArgs) => {
    const ctx = buildGlobalContext()
    return createGlobalVersionOp(args, ctx)
  }

  adapterWithAliases.findGlobalVersions = async (args: FindGlobalVersionsArgs) => {
    const ctx = buildGlobalContext()
    return findGlobalVersionsOp(args, ctx)
  }

  adapterWithAliases.restoreGlobalVersion = async (args: RestoreGlobalVersionArgs) => {
    const ctx = buildGlobalContext()
    return restoreGlobalVersionOp(args, ctx)
  }

  adapterWithAliases.getGlobals = async () => {
    const ctx = buildGlobalContext()
    return getGlobalsOp(ctx)
  }

  // Override delete to also delete versions
  const originalDelete = adapterWithAliases.delete
  adapterWithAliases.delete = async (args: { collection: string; id: string }) => {
    const ctx = buildVersionContext()
    // Delete all versions first
    await deleteAllVersions(args.collection, args.id, ctx)
    // Then delete the document
    return originalDelete(args)
  }

  // ============================================================================
  // Migration Operations
  // ============================================================================

  // Create migration store for this adapter instance
  const migrationStore = createMigrationStore()

  // Type for adapter with migration methods
  const adapterWithMigrations = adapterWithAliases as MockPayloadAdapter & {
    registerMigrations: (migrations: Migration[]) => void
    migrate: (options?: MigrateOptions) => Promise<any>
    migrateStatus: () => Promise<any>
    getMigrationHistory: () => Promise<any[]>
    migrateDown: (options?: MigrateDownOptions) => Promise<any>
    migrateRefresh: () => Promise<any>
    migrateFresh: (options?: MigrateFreshOptions) => Promise<any>
    migrateCreate: (options: MigrateCreateOptions) => Promise<any>
    getMigrationDir: () => string
    setMigrationDir: (dir: string) => void
    getMigrationSearchPaths: () => string[]
    setMigrationFiles: (files: MigrationFileInfo[]) => void
    discoverMigrations: () => Promise<MigrationFileInfo[]>
    initSchema: () => Promise<void>
    isInTransaction: () => Promise<boolean>
    setLockHeld: (held: boolean) => void
    on: (event: string, listener: (...args: any[]) => void) => void
    setMode: (mode: 'development' | 'production') => void
    setSeedFunction: (fn: () => Promise<void>) => void
    push: (options: PushOptions) => Promise<any>
    hooks?: SchemaInitHooks & AdapterHooks & GlobalHooks
  }

  // Register migrations
  adapterWithMigrations.registerMigrations = (migrations: Migration[]) => {
    // Call beforeSchemaInit hook if present (before registering migrations)
    if (migrationStore.hooks?.beforeSchemaInit) {
      // Trigger initSchema synchronously to set up the call order
      initSchemaOp(migrationStore)
    }
    registerMigrationsOp(migrationStore, migrations)
  }

  // Run pending migrations
  adapterWithMigrations.migrate = async (options?: MigrateOptions) => {
    const result = await migrateOp(migrationStore, options)

    // Track the operation
    operations.push({
      type: 'migrate' as any,
      collection: '_migrations',
      data: { migrations: result.ran.map((m: { name: string }) => m.name) },
      timestamp: Date.now(),
    })

    return result
  }

  // Get migration status
  adapterWithMigrations.migrateStatus = async () => {
    return migrateStatusOp(migrationStore)
  }

  // Get migration history
  adapterWithMigrations.getMigrationHistory = async () => {
    return getMigrationHistoryOp(migrationStore)
  }

  // Roll back migrations
  adapterWithMigrations.migrateDown = async (options?: MigrateDownOptions) => {
    const result = await migrateDownOp(migrationStore, options)

    // Track the operation
    operations.push({
      type: 'migrateDown' as any,
      collection: '_migrations',
      data: { migrations: result.rolledBack.map((m: { name: string }) => m.name) },
      timestamp: Date.now(),
    })

    return result
  }

  // Refresh migrations (rollback all and re-run)
  adapterWithMigrations.migrateRefresh = async () => {
    return migrateRefreshOp(migrationStore)
  }

  // Fresh migrations (drop all and re-run)
  adapterWithMigrations.migrateFresh = async (options?: MigrateFreshOptions) => {
    // Clear all data function
    const clearData = () => {
      collections.clear()
      things.clear()
      relationships.clear()
      nouns.clear()
    }

    return migrateFreshOp(migrationStore, options, clearData)
  }

  // Create new migration
  adapterWithMigrations.migrateCreate = async (options: MigrateCreateOptions) => {
    return migrateCreateOp(migrationStore, options)
  }

  // Get migration directory
  adapterWithMigrations.getMigrationDir = () => {
    return getMigrationDirOp(migrationStore)
  }

  // Set migration directory
  adapterWithMigrations.setMigrationDir = (dir: string) => {
    setMigrationDirOp(migrationStore, dir)
  }

  // Get migration search paths
  adapterWithMigrations.getMigrationSearchPaths = () => {
    return getMigrationSearchPathsOp()
  }

  // Set mock migration files for testing
  adapterWithMigrations.setMigrationFiles = (files: MigrationFileInfo[]) => {
    setMigrationFilesOp(migrationStore, files)
  }

  // Discover migrations from directory
  adapterWithMigrations.discoverMigrations = async () => {
    return discoverMigrationsOp(migrationStore)
  }

  // Initialize schema with hooks
  adapterWithMigrations.initSchema = async () => {
    return initSchemaOp(migrationStore)
  }

  // Check if in transaction
  adapterWithMigrations.isInTransaction = async () => {
    return isInTransactionOp(migrationStore)
  }

  // Set lock held state (for testing)
  adapterWithMigrations.setLockHeld = (held: boolean) => {
    setLockHeldOp(migrationStore, held)
  }

  // Register event listener
  adapterWithMigrations.on = (event: string, listener: (...args: any[]) => void) => {
    onEventOp(migrationStore, event, listener)
  }

  // Set adapter mode
  adapterWithMigrations.setMode = (mode: 'development' | 'production') => {
    setModeOp(migrationStore, mode)
  }

  // Set seed function
  adapterWithMigrations.setSeedFunction = (fn: () => Promise<void>) => {
    setSeedFunctionOp(migrationStore, fn)
  }

  // Push schema changes (development mode only)
  adapterWithMigrations.push = async (options: PushOptions) => {
    return pushOp(migrationStore, options)
  }

  // Hook into adapter.hooks setter to also set migration store hooks
  Object.defineProperty(adapterWithMigrations, 'hooks', {
    get() {
      return migrationStore.hooks
    },
    set(value: SchemaInitHooks & AdapterHooks & GlobalHooks) {
      migrationStore.hooks = value
      // Also preserve adapter hooks for other operations
      ;(adapterWithAliases as any)._hooks = value
    },
  })

  return adapterWithMigrations as MockPayloadAdapter
}

// ============================================================================
// HARNESS FACTORY
// ============================================================================

/**
 * Create a test harness for the Payload adapter
 *
 * @example
 * ```typescript
 * const harness = createPayloadAdapterHarness({
 *   namespace: 'https://test.do',
 *   seed: {
 *     posts: [{ id: '1', title: 'Hello World' }],
 *   },
 * })
 *
 * const result = await harness.adapter.find({ collection: 'posts' })
 * expect(result.docs).toHaveLength(1)
 * ```
 */
export function createPayloadAdapterHarness(
  config: PayloadAdapterHarnessConfig = {}
): PayloadAdapterHarness {
  const operations: AdapterOperation[] = []
  const things = createThingsStore()
  const relationships = createRelationshipsStore()
  const nouns = createNounsStore()

  const adapter = createMockAdapter(config, things, relationships, nouns, operations)

  // Seed initial data (without tracking operations)
  const seedData = (seed?: SeedData): void => {
    if (!seed) return

    for (const [collection, docs] of Object.entries(seed)) {
      const col = adapter._collections
      if (!col.has(collection)) {
        col.set(collection, new Map())
      }
      const collectionMap = col.get(collection)!

      for (const doc of docs) {
        const id = (doc.id as string) ?? crypto.randomUUID()
        const now = new Date().toISOString()
        const payloadDoc: PayloadDocument = {
          id,
          createdAt: (doc.createdAt as string) ?? now,
          updatedAt: (doc.updatedAt as string) ?? now,
          ...doc,
        }
        collectionMap.set(id, payloadDoc)

        // Also sync to things store
        const thing = adapter.documentToThing(collection, payloadDoc)
        things.create(thing)
      }
    }
  }

  // Initial seed
  seedData(config.seed)

  // Reset function
  const reset = (options?: { hard?: boolean }): void => {
    // Clear operations
    operations.length = 0

    // Clear all data
    adapter._collections.clear()
    things.clear()
    relationships.clear()
    nouns.clear()

    // Restore seed if not hard reset and behavior is restore-seed
    if (!options?.hard && config.resetBehavior === 'restore-seed') {
      seedData(config.seed)
    }
  }

  return {
    adapter,
    things,
    relationships,
    nouns,
    operations,
    config,
    reset,
  }
}
