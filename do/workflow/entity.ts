/**
 * Entity Proxy for WorkflowContext
 *
 * Provides a typed entity access pattern via the $ context:
 *   $.Product.define(schema)  // Register schema
 *   $.Product.create(data)    // Create with $type: 'Product'
 *   $.Product.list(opts)      // List where $type = 'Product'
 *   $.Product(id).get()       // Get single entity
 *   $.Product(id).update(d)   // Update single entity
 *   $.Product(id).delete()    // Delete single entity
 *   $.Product(id).expand(['customer']).get() // Get with relation expansion (do-lekf.5)
 *
 * Supports AI-generated fields (do-lekf.4):
 *   Fields defined with natural language prompts are automatically
 *   generated via AI when not provided during create().
 *
 * Relation Operators (do-lekf.5):
 *   -> Forward exact: auto-populate foreign key
 *   <- Backward: enable reverse lookups
 *   ~> Forward fuzzy: AI-matched semantic reference
 *   <~ Backward fuzzy: AI-matched backlink
 *
 * @module do/workflow/entity
 */

import type { ThingsStore, Thing, StorableData } from '../../db'
import type { EntitySchema as UnifiedEntitySchema, FieldDefinition as UnifiedFieldDefinition, RelationDefinition } from '../schema/types'

// Import AI field generation utilities from the dedicated module
import {
  buildAIPrompt as buildAIPromptFromModule,
  type AIGenerateFunction,
  type AIGenerationContext,
} from '../schema/ai-fields'

// Re-export types from ai-fields for backward compatibility
export type { AIGenerateFunction, AIGenerationContext }

/**
 * Helper to get relation definition from schema.relations
 * Handles both Map and plain object (workers runtime may serialize Maps as plain objects)
 */
function getRelation(relations: Map<string, RelationDefinition> | Record<string, RelationDefinition>, name: string): RelationDefinition | undefined {
  if (relations instanceof Map) {
    return relations.get(name)
  }
  return (relations as Record<string, RelationDefinition>)[name]
}

/**
 * Helper to iterate over schema.relations
 * Handles both Map and plain object (workers runtime may serialize Maps as plain objects)
 */
function* iterateRelations(relations: Map<string, RelationDefinition> | Record<string, RelationDefinition>): Iterable<[string, RelationDefinition]> {
  if (relations instanceof Map) {
    yield* relations
  } else {
    yield* Object.entries(relations as Record<string, RelationDefinition>)
  }
}

/**
 * Schema definition for an entity type.
 * Currently a placeholder - can be extended for validation.
 */
export interface EntitySchema {
  /** Entity type name */
  name?: string
  /** Field definitions (for future validation) */
  fields?: Record<string, FieldDefinition>
  /** Whether to validate on create/update */
  strict?: boolean
}

/**
 * Field definition for schema validation.
 */
export interface FieldDefinition {
  type: 'string' | 'number' | 'boolean' | 'object' | 'array'
  required?: boolean
  default?: unknown
}

/**
 * Options for listing entities
 */
export interface EntityListOptions {
  limit?: number
  offset?: number
  /** Relations to expand in results (do-lekf.5) */
  expand?: string[]
}

/**
 * Options for getting entities with relation expansion (do-lekf.5)
 */
export interface EntityGetOptions {
  /** Relations to expand in result */
  expand?: string[]
}

/**
 * Single entity accessor returned by $.Entity(id)
 */
export interface EntityInstance<T extends StorableData = StorableData> {
  /** Get the entity by ID */
  get(options?: EntityGetOptions): Promise<Thing<T> | null>
  /** Update the entity */
  update(data: Partial<T>): Promise<Thing<T>>
  /** Delete the entity */
  delete(): Promise<void>
  /**
   * Set relations to expand when fetching (do-lekf.5)
   * @param relations - Array of relation field names to expand
   * @returns A new EntityInstance with expand configuration
   */
  expand(relations: string[]): EntityInstance<T>
}

/**
 * Entity type accessor returned by $.Entity
 */
export interface EntityAccessor<T extends StorableData = StorableData> {
  /** Define the schema for this entity type */
  define(schema: EntitySchema): void
  /** Create a new entity */
  create(data: T): Promise<Thing<T>>
  /** List entities of this type */
  list(options?: EntityListOptions): Promise<Thing<T>[]>
}

/**
 * Combined type that is both an accessor and callable for single-entity access
 */
export type EntityProxy<T extends StorableData = StorableData> =
  EntityAccessor<T> & ((id: string) => EntityInstance<T>)

/**
 * Configuration for the entity proxy
 */
export interface EntityProxyConfig {
  /** The things store to delegate to */
  things: ThingsStore
  /** Schema registry (legacy entity schemas) */
  schemas: Map<string, EntitySchema>
  /** Unified schema registry with AI field support (do-lekf.4) */
  unifiedSchemas?: Map<string, UnifiedEntitySchema>
  /** AI generation function (optional, for testing/mocking) */
  aiGenerate?: AIGenerateFunction
}

/**
 * Create an entity instance with expand configuration (do-lekf.5)
 *
 * @param things - The things store
 * @param id - Entity ID
 * @param relationsToExpand - Relations to expand on get
 * @param entityName - Entity type name for relation resolution
 * @param unifiedSchemas - Schema registry for relation definitions
 * @returns EntityInstance with expand support
 */
function createEntityInstance<T extends StorableData = StorableData>(
  things: ThingsStore,
  id: string,
  relationsToExpand: string[] = [],
  entityName: string,
  unifiedSchemas?: Map<string, UnifiedEntitySchema>
): EntityInstance<T> {
  return {
    async get(options?: EntityGetOptions): Promise<Thing<T> | null> {
      const expandFields = options?.expand ?? relationsToExpand

      const entity = await things.get(id) as Thing<T> | null
      if (!entity || expandFields.length === 0) {
        return entity
      }

      // Expand relations if requested (do-lekf.5)
      return expandRelations(
        entity,
        expandFields,
        entityName,
        things,
        unifiedSchemas
      )
    },

    async update(data: Partial<T>): Promise<Thing<T>> {
      return things.update(id, data) as Promise<Thing<T>>
    },

    async delete(): Promise<void> {
      return things.delete(id)
    },

    expand(relations: string[]): EntityInstance<T> {
      // Return new instance with expanded relations configured
      return createEntityInstance(things, id, relations, entityName, unifiedSchemas)
    },
  }
}

/**
 * Expand relations on an entity (do-lekf.5)
 *
 * Supports:
 * - Forward relations (->): Fetches the referenced entity by ID
 * - Backward relations (<-): Fetches entities that reference this entity
 * - Fuzzy relations (~>, <~): Currently treated as exact (AI matching not yet implemented)
 *
 * @param entity - The entity to expand relations on
 * @param relations - Names of relation fields to expand
 * @param entityName - Entity type name
 * @param things - Things store for fetching related entities
 * @param unifiedSchemas - Schema registry with relation definitions
 * @returns Entity with expanded relations
 */
async function expandRelations<T extends StorableData>(
  entity: Thing<T>,
  relations: string[],
  entityName: string,
  things: ThingsStore,
  unifiedSchemas?: Map<string, UnifiedEntitySchema>
): Promise<Thing<T>> {
  if (!unifiedSchemas) {
    return entity
  }

  const schema = unifiedSchemas.get(entityName)
  if (!schema || !schema.relations) {
    return entity
  }

  const expanded: Record<string, unknown> = { ...entity }

  for (const relationName of relations) {
    const relationDef = getRelation(schema.relations, relationName)
    if (!relationDef) {
      continue // Skip unknown relations
    }

    const { direction, targetType, backref, array } = relationDef

    if (direction === 'forward') {
      // Forward relation: fetch the referenced entity
      // The foreign key is stored as {relationName}Id or just the value
      const foreignKeyField = `${relationName}Id`
      const foreignKey = (entity as Record<string, unknown>)[foreignKeyField] as string | undefined
        ?? (entity as Record<string, unknown>)[relationName] as string | undefined

      if (foreignKey && typeof foreignKey === 'string') {
        const relatedEntity = await things.get(foreignKey)
        expanded[relationName] = relatedEntity
      }
    } else if (direction === 'backward') {
      // Backward relation: find entities that reference this entity
      // Use the backref field to find the foreign key field on target entities
      const searchField = backref ?? entityName.toLowerCase() + 'Id'

      const relatedEntities = await things.list({ type: targetType })
      const matchingEntities = relatedEntities.filter((related) => {
        const relatedData = related as Record<string, unknown>
        // Check both {backref} and {backref}Id fields
        return relatedData[searchField] === entity.$id
          || relatedData[`${searchField}Id`] === entity.$id
      })

      expanded[relationName] = array ? matchingEntities : matchingEntities[0] ?? null
    }
  }

  return expanded as Thing<T>
}

/**
 * Resolve foreign key for a relation field during create (do-lekf.5)
 *
 * When creating an entity with relation fields, this function
 * ensures the foreign key is properly stored.
 *
 * @param data - Entity data being created
 * @param entityName - Entity type name
 * @param unifiedSchemas - Schema registry with relation definitions
 * @returns Data with resolved foreign keys
 */
export function resolveRelationForeignKeys<T extends StorableData>(
  data: T,
  entityName: string,
  unifiedSchemas?: Map<string, UnifiedEntitySchema>
): T {
  if (!unifiedSchemas) {
    return data
  }

  const schema = unifiedSchemas.get(entityName)
  if (!schema || !schema.relations) {
    return data
  }

  const resolved: Record<string, unknown> = { ...data }

  for (const [fieldName, relationDef] of iterateRelations(schema.relations)) {
    if (relationDef.direction !== 'forward') {
      continue // Only handle forward relations for foreign keys
    }

    const fieldValue = (data as Record<string, unknown>)[fieldName]

    // If value is a string ID, store it as {field}Id for clarity
    if (typeof fieldValue === 'string') {
      resolved[`${fieldName}Id`] = fieldValue
      // Keep the original field too for convenience
      resolved[fieldName] = fieldValue
    }
    // If value is an object with $id, extract the ID
    else if (fieldValue && typeof fieldValue === 'object' && '$id' in fieldValue) {
      const refId = (fieldValue as { $id: string }).$id
      resolved[`${fieldName}Id`] = refId
      resolved[fieldName] = refId
    }
  }

  return resolved as T
}

/**
 * Default AI generation function using @dotdo/ai template literals.
 * Falls back to empty string if AI module is not available.
 */
async function defaultAIGenerate(prompt: string, context: AIGenerationContext): Promise<string> {
  try {
    // Dynamic import to avoid circular dependencies and allow optional AI module
    const { ai } = await import('../../ai')

    // Build the full prompt with context
    const fullPrompt = buildAIPrompt(prompt, context)

    // Generate the value using the AI module
    const result = await ai`${fullPrompt}`
    return result
  } catch (error) {
    // If AI module is not available or fails, return empty string
    // This allows the system to work without AI in test/dev environments
    if (error instanceof Error && (
      error.message.includes('Cannot find module') ||
      error.message.includes('ai-providers not configured') ||
      error.message.includes('Mock model not allowed')
    )) {
      return ''
    }
    throw error
  }
}

/**
 * Build a full AI prompt with context from entity data and schema instructions.
 */
function buildAIPrompt(fieldPrompt: string, context: AIGenerationContext): string {
  const { entityType, fieldName, entityData, instructions } = context

  // Build context string from entity data
  const dataContext = Object.entries(entityData)
    .filter(([key]) => !key.startsWith('$')) // Exclude system fields
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
    .join('\n')

  // Construct the full prompt
  let fullPrompt = `Generate the "${fieldName}" field for a ${entityType} entity.\n\n`

  if (instructions) {
    fullPrompt += `Instructions: ${instructions}\n\n`
  }

  fullPrompt += `Field description: ${fieldPrompt}\n\n`

  if (dataContext) {
    fullPrompt += `Entity data:\n${dataContext}\n\n`
  }

  fullPrompt += `Generate only the field value, no explanation or formatting.`

  return fullPrompt
}

/**
 * Get AI-generated fields from a unified entity schema.
 * Returns a map of field name to field definition for fields that need AI generation.
 */
function getGeneratedFields(
  unifiedSchemas: Map<string, UnifiedEntitySchema> | undefined,
  entityName: string
): Map<string, UnifiedFieldDefinition> {
  const generatedFields = new Map<string, UnifiedFieldDefinition>()

  if (!unifiedSchemas) {
    return generatedFields
  }

  const schema = unifiedSchemas.get(entityName)
  if (!schema) {
    return generatedFields
  }

  // Handle both Map and plain object (workers runtime may serialize Maps as plain objects)
  const fields = schema.fields instanceof Map
    ? schema.fields
    : new Map(Object.entries(schema.fields as Record<string, UnifiedFieldDefinition>))

  for (const [fieldName, fieldDef] of fields) {
    if (fieldDef.generated && fieldDef.prompt) {
      generatedFields.set(fieldName, fieldDef)
    }
  }

  return generatedFields
}

/**
 * Generate AI field values for an entity (do-lekf.4)
 *
 * @param data - Original entity data
 * @param entityName - Entity type name
 * @param unifiedSchemas - Schema registry with field definitions
 * @param aiGenerate - AI generation function
 * @returns Entity data with AI-generated fields populated
 */
async function generateAIFields<T extends StorableData>(
  data: T,
  entityName: string,
  unifiedSchemas: Map<string, UnifiedEntitySchema> | undefined,
  aiGenerate: AIGenerateFunction
): Promise<Record<string, unknown>> {
  // Get AI-generated fields from the unified schema
  const generatedFields = getGeneratedFields(unifiedSchemas, entityName)

  // Start with original data
  const entityData = { ...data } as Record<string, unknown>

  // If no generated fields, return original data
  if (generatedFields.size === 0) {
    return entityData
  }

  // Get schema directives for AI context
  const schema = unifiedSchemas?.get(entityName)
  const instructions = schema?.directives.$instructions
  const fuzzyThreshold = schema?.directives.$fuzzyThreshold

  // Generate each missing AI field
  for (const [fieldName, fieldDef] of generatedFields) {
    // Only generate if the field was not provided by the user
    if (entityData[fieldName] === undefined && fieldDef.prompt) {
      // Build context object, only including defined values (exactOptionalPropertyTypes)
      const context: AIGenerationContext = {
        entityType: entityName,
        fieldName,
        entityData: data as Record<string, unknown>,
      }
      if (instructions !== undefined) {
        context.instructions = instructions
      }
      if (fuzzyThreshold !== undefined) {
        context.fuzzyThreshold = fuzzyThreshold
      }

      try {
        const generatedValue = await aiGenerate(fieldDef.prompt, context)
        if (generatedValue) {
          entityData[fieldName] = generatedValue
        }
      } catch (error) {
        // Log but don't fail the create - AI generation is optional
        console.warn(`Failed to generate AI field "${fieldName}" for ${entityName}:`, error)
      }
    }
  }

  return entityData
}

/**
 * Create an entity accessor for a specific entity type
 *
 * @param config - Entity proxy configuration
 * @param entityName - Name of the entity type (e.g., 'Product')
 * @returns EntityProxy that can be used as both accessor and function
 */
export function createEntityAccessor<T extends StorableData = StorableData>(
  config: EntityProxyConfig,
  entityName: string
): EntityProxy<T> {
  const { things, schemas, unifiedSchemas, aiGenerate = defaultAIGenerate } = config

  // Create the instance accessor factory
  const instanceAccessor = (id: string): EntityInstance<T> =>
    createEntityInstance(things, id, [], entityName, unifiedSchemas)

  // Create the type-level accessor methods
  const typeAccessor: EntityAccessor<T> = {
    define(schema: EntitySchema): void {
      schemas.set(entityName, { ...schema, name: entityName })
    },

    async create(data: T): Promise<Thing<T>> {
      // Generate AI fields if schema defines them (do-lekf.4)
      const dataWithAI = await generateAIFields(data, entityName, unifiedSchemas, aiGenerate)

      // Resolve foreign keys for relation fields (do-lekf.5)
      const resolvedData = resolveRelationForeignKeys(dataWithAI as T, entityName, unifiedSchemas)

      return things.create({ $type: entityName, ...resolvedData }) as Promise<Thing<T>>
    },

    async list(options?: EntityListOptions): Promise<Thing<T>[]> {
      // Build list options, only including defined values (exactOptionalPropertyTypes)
      const listOpts: { type: string; limit?: number; offset?: number } = {
        type: entityName,
      }
      if (options?.limit !== undefined) {
        listOpts.limit = options.limit
      }
      if (options?.offset !== undefined) {
        listOpts.offset = options.offset
      }
      const entities = await things.list(listOpts) as Thing<T>[]

      // Expand relations if requested (do-lekf.5)
      if (options?.expand && options.expand.length > 0) {
        return Promise.all(
          entities.map((entity) =>
            expandRelations(entity, options.expand!, entityName, things, unifiedSchemas)
          )
        )
      }

      return entities
    },
  }

  // Combine function and object properties
  // The proxy is callable as a function for instance access
  // and has methods for type-level operations
  const proxy = Object.assign(instanceAccessor, typeAccessor)

  return proxy as EntityProxy<T>
}

/**
 * Check if a property name looks like an entity name (PascalCase or starts with uppercase)
 *
 * @param name - Property name to check
 * @returns true if the name looks like an entity name
 */
export function isEntityName(name: string): boolean {
  // Entity names are PascalCase (start with uppercase letter)
  return /^[A-Z]/.test(name)
}

/**
 * Known context properties that should NOT be treated as entity names
 */
const RESERVED_CONTEXT_PROPERTIES = new Set([
  // Methods
  'send',
  'try',
  'do',
  'run',
  'getRequestId',
  'getMetadata',
  'setMetadata',
  'hasContext',
  // Properties
  'on',
  'every',
  'integrations',
  'fs',
  'git',
  'bash',
  'npm',
  // Internal properties (prefixed with _)
  // These are handled by checking for _ prefix
])

/**
 * Check if a property is a reserved context property
 *
 * @param name - Property name to check
 * @returns true if the property is reserved
 */
export function isReservedProperty(name: string): boolean {
  return RESERVED_CONTEXT_PROPERTIES.has(name) || name.startsWith('_')
}
