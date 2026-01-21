/**
 * @dotdo/api - Self-Describing Hono API
 *
 * Provides a HATEOAS-compliant API framework with automatic SDK, CLI, and MCP generation.
 * Define your resources once and get a fully discoverable, self-documenting API.
 *
 * ## Key Features
 *
 * - **HATEOAS Links**: Clickable hypermedia links for API discovery
 * - **OpenAPI Generation**: Auto-generate OpenAPI specs from resource definitions
 * - **Resource DSL**: Fluent API for defining entities with fields, relations, and hooks
 * - **Rate Limiting**: Built-in rate limiting middleware with configurable tiers
 * - **Request Scoping**: Isolated contexts for multi-tenant resource registries
 *
 * @example
 * ```typescript
 * import { createAPI, defineResource, generateOpenAPI } from '@dotdo/api'
 *
 * // Create the API
 * const app = createAPI({
 *   basePath: '/api/v1',
 *   cors: { allowedOrigins: ['https://app.example.com'] },
 *   auth: { enabled: true, secret: env.JWT_SECRET }
 * })
 *
 * // Define a resource
 * const Customer = defineResource<CustomerData>('customers')
 *   .fields({
 *     name: { type: 'string', required: true },
 *     email: { type: 'string', format: 'email' }
 *   })
 *   .relations({ orders: { type: 'hasMany', resource: 'orders' } })
 *   .build()
 *
 * // Generate OpenAPI spec
 * const spec = generateOpenAPI({ title: 'My API', version: '1.0.0' })
 * ```
 *
 * @module @dotdo/api
 */

export { createAPI } from './app'

// Resource definition
export {
  defineResource,
  getResource,
  getAllResources,
  clearRegistry,
  clearGlobalRegistry,
  // Request-scoped context for tenant isolation
  createResourceContext,
  runWithResourceContext,
  getCurrentResourceContext,
  getOrCreateResourceContext,
  type ResourceContext,
  type ResourceDefinition,
  type ResourceFields,
  type FieldDef,
  type RelationDef,
  type ActionDef,
  type HookDef,
  type ComputedFieldDef,
  type RouteDefinitions,
} from './resource'

// HATEOAS link generation
export {
  generateLinks,
  generateCollectionLinks,
  withLinks,
  withCollectionLinks,
  // API root and discoverability
  generateAPIRootLinks,
  generateAPIRoot,
  // Error responses with links
  generateErrorLinks,
  createErrorResponse,
  // Types
  type Link,
  type LinkRelation,
  type HATEOASResponse,
  type ResourceConfig,
  type CollectionLinksOptions,
  type APIRootConfig,
  type ErrorResponse,
} from './hateoas'
export {
  generateOpenAPI,
  OpenAPIGenerator,
  specToYAML,
  createSwaggerUI,
  addOpenAPIEndpoints,
  type OpenAPISpec,
  type InfoObject,
  type ContactObject,
  type LicenseObject,
  type ServerObject,
  type PathsObject,
  type PathItemObject,
  type OperationObject,
  type ParameterObject,
  type RequestBodyObject,
  type ResponsesObject,
  type ResponseObject,
  type ComponentsObject,
  type SchemaObject,
  type MediaTypeObject,
  type ReferenceObject,
  type SecuritySchemeObject,
  type SecurityRequirementObject,
  type TagObject,
  type GenerateOpenAPIOptions
} from './openapi'
export { generateSDK } from './sdk'
export {
  generateMCPTools,
  generateMCPServerConfig,
  MCPGenerator,
  type MCPTool,
  type JSONSchema,
  type JSONSchemaProperty,
  type MCPServerConfig
} from './codegen/mcp'

// Middleware layer - cross-cutting concerns
// See api/middleware/index.ts for architecture documentation
export {
  // Rate limiting
  RateLimiter,
  rateLimitMiddleware,
  createRateLimiter,
  DEFAULT_TIERS,
  type RateLimitConfig,
  type RateLimitTier,
  type RateLimitResult,
  type RateLimitSqlStorage,
  // Rate limiter DO for distributed state
  RateLimiterDO,
  type RateLimitCheckParams,
  type RateLimitCheckResult,
} from './middleware'
