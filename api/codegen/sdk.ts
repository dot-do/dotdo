// SDK code generation from resource definitions
import { parseRoutePath } from '../route-path.js'
import { generateRoutes, type ResourceDefinition } from '../resource.js'
import type { StorableData } from '@dotdo/db'
import type {
  OpenAPISpec,
  SchemaObject,
  OperationObject,
  SecuritySchemeObject
} from '../openapi'

export interface SDKGeneratorOptions {
  output?: 'string' | 'file'
  filePath?: string
  includeJSDoc?: boolean
}

const apiError = `
export class APIError extends Error {
  constructor(message: string, public status: number, public response?: unknown) {
    super(message)
    this.name = 'APIError'
  }
}
`

const reserved = new Set((
  'arguments await break case catch class const continue debugger default delete do else enum eval export extends ' +
  'false finally for function if implements import in instanceof interface let new null package private protected ' +
  'public return static super switch this throw true try typeof var void while with yield data query request encodeURIComponent ' +
  'any bigint boolean never number object string symbol undefined unknown Array Date Error Omit Partial Promise Record'
).split(' '))

// A collision would silently merge interfaces or overwrite a client method.
function declareNames(...reserved: string[]) {
  const used = new Set(reserved)
  return (name: string, guidance = '') => {
    if (used.has(name)) throw new Error('Duplicate SDK name ' + name + guidance)
    used.add(name)
    return name
  }
}

function property(name: string) {
  if (name === '__proto__') return '["__proto__"]'
  return /^[a-zA-Z_$][\w$]*$/.test(name) ? name : JSON.stringify(name)
}

function comment(text: string) {
  return text.replace(/[\r\n\u2028\u2029]+/g, ' ').replaceAll('*/', '* /')
}

function toSafeIdentifier(str: string): string {
  const name = str
    .replace(/[-_\s]+(.)?/g, (_, c) => c ? c.toUpperCase() : '')
    .replace(/[^a-zA-Z0-9]/g, '')
    .replace(/^[0-9]/, '_$&')
  if (!name) throw new Error('Missing usable SDK identifier for ' + str)
  return name
}

function typeName(str: string): string {
  const name = toSafeIdentifier(str)
  return reserved.has(name) ? '_' + name : name
}

/**
 * Capitalize first letter
 */
function capitalize(str: string): string {
  return str.charAt(0).toUpperCase() + str.slice(1)
}

function instancePath(route: string) {
  const { path, names } = parseRoutePath(route)
  if (names.size > 1) throw new Error('An instance method requires a single resource ID in ' + route)
  const [name = 'id'] = names
  return path.split('{' + name + '}').map(part => JSON.stringify(part)).join(' + encodeURIComponent(id) + ')
}

// Both resource and OpenAPI clients use the same transport and error handling.
// Resource clients historically use apiKey as a bearer token.
function renderClient(methods: string, schemes?: SecuritySchemeObject[]) {
  const bearer = schemes?.some(s => s.type === 'http' && s.scheme?.toLowerCase() === 'bearer')
  const key = schemes?.find(s => s.type === 'apiKey' && s.in !== 'cookie')
  const token = schemes ? 'options.token ?? options.bearerToken' : 'options.apiKey'
  const keyName = JSON.stringify(key?.name ?? 'X-API-Key')

  return `
export interface ClientOptions {
  baseUrl: string
  ${bearer ? 'token?: string\n  bearerToken?: string' : ''}
  ${key || !schemes ? 'apiKey?: string' : ''}
  headers?: Record<string, string>
}

export function createClient(options: ClientOptions) {
  const { baseUrl, headers = {} } = options

  async function request<T>(
    path: string,
    method = 'GET',
    body?: unknown,
    query?: Record<string, unknown>
  ): Promise<T> {
    const requestHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
      ...headers
    }
    const params = new URLSearchParams()
    for (const [name, value] of Object.entries(query ?? {})) {
      if (value === undefined) continue
      for (const item of Array.isArray(value) ? value : [value]) params.append(name, String(item))
    }
    ${bearer || !schemes ? `const token = ${token}
    if (token) requestHeaders.Authorization = 'Bearer ' + token` : ''}
    ${!key ? '' : key.in === 'query'
      ? `if (options.apiKey) params.set(${keyName}, options.apiKey)`
      : `if (options.apiKey) requestHeaders[${keyName}] = options.apiKey`}

    const url = baseUrl + path + (params.size ? '?' + params : "")
    const response = await fetch(url, {
      method,
      headers: requestHeaders,
      body: JSON.stringify(body)
    })
    if (!response.ok) {
      const error = await response.json().catch(() => null)
      const detail = error && typeof error === 'object'
        ? 'error' in error ? error.error : 'message' in error ? error.message : null
        : null
      const message = typeof detail === 'string' ? detail : response.statusText || 'Request failed'
      throw new APIError(message, response.status, error)
    }
    if (response.status === 204 || method === 'HEAD') return undefined as T
    const text = await response.text()
    return text ? JSON.parse(text) : undefined as T
  }

  return {
${methods}
  }
}
`
}

// Generating methods needs route and field metadata, never a shared entity schema or hooks.
type SDKResource<T extends StorableData> = Pick<ResourceDefinition<T>, 'name' | 'fields' | 'actions' | 'relations' | 'routes'>

/**
 * SDK Generator class - generates TypeScript client SDK from resource definitions
 */
export class SDKGenerator<T extends StorableData = StorableData> {
  constructor(private resources: SDKResource<T>[]) {}

  /**
   * Generate TypeScript interfaces from Zod schemas
   */
  generateTypes(): string {
    const types = [apiError]
    const declareType = declareNames('APIError', 'ClientOptions')

    // Generate interface for each resource
    for (const resource of this.resources) {
      const interfaceName = declareType(this.resourceType(resource.name))

      types.push(`
/**
 * ${interfaceName} resource type
 */
export interface ${interfaceName} {`)

      // Generate fields from the resource definition
      for (const [fieldName, fieldDef] of Object.entries(resource.fields)) {
        const optional = fieldDef.required ? '' : '?'
        const tsType = this.mapFieldTypeToTS(fieldDef.type)
        types.push(`  ${property(fieldName)}${optional}: ${tsType}`)
      }

      // Always include $id field
      if (!resource.fields['$id']) {
        types.push(`  $id: string`)
      }

      types.push(`}\n`)
    }

    return types.join('\n')
  }

  /**
   * Generate the client factory function
   */
  generateClient(): string {
    return renderClient(this.resources.map(r => `    ${property(r.name)}: ${this.generateResourceProxy(r)}`).join(',\n'))
  }

  generateMethods(resource: SDKResource<T>, routes = this.routes(resource)): string {
    const item = this.resourceType(resource.name)
    const docs = [
      resource.relations && 'Relations: ' + Object.keys(resource.relations).join(', '),
      resource.actions && 'Actions: ' + Object.keys(resource.actions).join(', '),
    ].filter(Boolean).join('. ')
    return `
        /**
         * List resources. ${comment(docs)}
         * @example await client[${comment(JSON.stringify(resource.name))}].list()
         */
        async list(): Promise<${item}[]> {
          const result = await request<${item}[] | { data: ${item}[] }>(${JSON.stringify(routes.list.path)})
          return Array.isArray(result) ? result : result.data
        },
        /** @param id Resource ID */
        async get(id: string): Promise<${item}> {
          return request<${item}>(${instancePath(routes.get.path)})
        },
        async create(data: Omit<${item}, '$id'>): Promise<${item}> {
          return request<${item}>(${JSON.stringify(routes.create.path)}, 'POST', data)
        },
        async update(id: string, data: Partial<Omit<${item}, '$id'>>): Promise<${item}> {
          return request<${item}>(${instancePath(routes.update.path)}, 'PUT', data)
        },
        async delete(id: string): Promise<void> {
          return request<void>(${instancePath(routes.delete.path)}, 'DELETE')
        }`
  }

  private routes(resource: SDKResource<T>) {
    const defaults = generateRoutes(resource.name, resource.actions, resource.relations)
    const { actions, relations, ...crud } = resource.routes ?? {}
    return {
      ...defaults, ...crud,
      actions: { ...defaults.actions, ...actions },
      relations: { ...defaults.relations, ...relations },
    }
  }

  private generateResourceProxy(resource: SDKResource<T>): string {
    const routes = this.routes(resource)
    const declareMethod = declareNames('get', 'update', 'delete')
    const methods = [
      'get: () => collection.get(id)',
      `update: (data: Partial<Omit<${this.resourceType(resource.name)}, '$id'>>) => collection.update(id, data)`,
      'delete: () => collection.delete(id)',
    ]
    for (const [name, relation] of Object.entries(resource.relations ?? {})) {
      const type = this.resources.some(r => r.name === relation.resource) ? this.resourceType(relation.resource) : 'unknown'
      declareMethod(name)
      const path = instancePath(routes.relations[name].path)
      methods.push(relation.type === 'hasMany'
        ? `${property(name)}: {
            async list(): Promise<${type}[]> {
              const result = await request<${type}[] | { data: ${type}[] }>(${path})
              return Array.isArray(result) ? result : result.data
            }
          }`
        : `${property(name)}: { get: () => request<${type}>(${path}) }`)
    }
    for (const [name, { method, path }] of Object.entries(routes.actions)) {
      declareMethod(name)
      const args = method === 'GET' || method === 'HEAD' ? 'undefined, params' : 'params'
      methods.push(`${property(name)}: (params?: Record<string, unknown>) =>
            request(${instancePath(path)}, ${JSON.stringify(method)}, ${args})`)
    }
    return `(() => {
      const collection = {${this.generateMethods(resource, routes)}
      }
      return Object.assign((id: string) => {
        if (!id) throw new Error('Resource ID is required')
        return {
          ${methods.join(',\n          ')}
        }
      }, collection)
    })()`
  }

  private resourceType(name: string) {
    return typeName(capitalize(this.singular(name)))
  }

  /**
   * Generate complete SDK code
   */
  generate(): string {
    const parts: string[] = []

    // Header
    parts.push(`// Auto-generated TypeScript SDK
// Generated at: ${new Date().toISOString()}
// Do not edit manually
`)

    // Types
    parts.push(this.generateTypes())

    // Client
    parts.push(this.generateClient())

    return parts.join('\n')
  }

  /**
   * Helper: Convert plural to singular (simple implementation)
   */
  private singular(str: string): string {
    if (str.endsWith('ies')) {
      return str.slice(0, -3) + 'y'
    }
    if (/(?:[sxz]|ch|sh)es$/.test(str)) {
      return str.slice(0, -2)
    }
    if (str.endsWith('s')) {
      return str.slice(0, -1)
    }
    return str
  }

  /**
   * Helper: Map field type to TypeScript type
   */
  private mapFieldTypeToTS(type: string): string {
    const typeMap: Record<string, string> = {
      string: 'string',
      number: 'number',
      integer: 'number',
      boolean: 'boolean',
      date: 'Date',
      array: 'unknown[]',
      object: 'Record<string, unknown>'
    }
    return typeMap[type] || 'unknown'
  }
}

/**
 * Generate SDK code from resource definitions
 * @param resources - Array of resource definitions
 * @param options - Generation options
 */
export function generateSDK<T extends StorableData = StorableData>(
  resources: SDKResource<T>[],
  _options?: SDKGeneratorOptions
): string {
  return new SDKGenerator<T>(resources).generate()
}

// ============================================================================
// SDK Generation from OpenAPI Spec
// ============================================================================

/**
 * Options for SDK generation from OpenAPI spec
 */
export interface SDKFromOpenAPIOptions {
  /** Package name for the generated SDK */
  packageName?: string
  /** Whether to include timestamps in generated code */
  includeTimestamp?: boolean
  /** Target runtime environment */
  runtime?: 'node' | 'browser' | 'universal'
}

/**
 * SDK Generator from OpenAPI Spec - generates TypeScript client SDK from OpenAPI 3.0 specs
 */
export class SDKFromOpenAPIGenerator {
  constructor(private spec: OpenAPISpec) {}

  /**
   * Generate TypeScript interfaces from component schemas
   */
  generateTypes(): string {
    const types = [apiError]
    const declareType = declareNames('APIError', 'ClientOptions')
    for (const [name, schema] of Object.entries(this.spec.components?.schemas ?? {})) {
      const type = this.schemaToType(schema)
      const id = declareType(typeName(name))
      if (schema.description) types.push(`/** ${comment(schema.description)} */`)
      types.push(schema.properties && !schema.$ref ? `export interface ${id} ${type}` : `export type ${id} = ${type}`)
    }
    return types.join('\n')
  }

  // Declarations, nested properties, parameters, request bodies and responses
  // all use the same conversion, including non-object components.
  private schemaToType(schema: SchemaObject): string {
    if (schema.$ref) return typeName(schema.$ref.replace('#/components/schemas/', ''))
    if (schema.enum?.length) return schema.enum.map(v => JSON.stringify(v)).join(' | ')
    if (schema.properties) {
      const fields = Object.entries(schema.properties).map(([name, field]) => {
        const optional = schema.required?.includes(name) ? '' : '?'
        const doc = field.description ? `  /** ${comment(field.description)} */\n` : ''
        return `${doc}  ${property(name)}${optional}: ${this.schemaToType(field)}`
      })
      return `{\n${fields.join('\n')}\n}`
    }
    switch (schema.type) {
      case 'array': {
        const item = schema.items ? this.schemaToType(schema.items) : 'unknown'
        return item.includes(' | ') ? `Array<${item}>` : `${item}[]`
      }
      case 'string': case 'boolean': return schema.type
      case 'integer': case 'number': return 'number'
      case 'object': return 'Record<string, unknown>'
      default: return 'unknown'
    }
  }

  generateOperations(): string {
    const methods: string[] = []
    const declareMethod = declareNames()
    for (const [path, item] of Object.entries(this.spec.paths)) {
      for (const method of ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'] as const) {
        const operation = item[method]
        if (!operation) continue
        const name = toSafeIdentifier(operation.operationId || this.generateOperationId(path, method))
        declareMethod(name, '. Set distinct operationId values.')
        methods.push(this.generateMethod(name, path, method.toUpperCase(), operation))
      }
    }
    return methods.join(',\n\n')
  }

  generateMethods(): string {
    return this.generateOperations()
  }

  private generateMethod(name: string, path: string, method: string, operation: OperationObject): string {
    const params = operation.parameters ?? []
    const query = params.filter(p => p.in === 'query')
    const body = operation.requestBody
    const signature: string[] = []
    const encoded = new Map<string, string>()
    const pathExpr = path.replace(/[\\`$]/g, '\\$&').replace(/\{([^}]+)\}/g, (_, param: string) => {
      if (!encoded.has(param)) {
        const id = /^[a-zA-Z][\w$]*$/.test(param) && !reserved.has(param) ? param : '_arg' + encoded.size
        signature.push(`${id}: string`)
        encoded.set(param, `\${encodeURIComponent(${id})}`)
      }
      return encoded.get(param)!
    })

    const requiredQuery = query.some(p => p.required)
    if (body) {
      const schema = body.content['application/json']?.schema
      const type = schema ? this.schemaToType(schema) : 'unknown'
      signature.push(body.required ? `data: ${type}` : requiredQuery ? `data: ${type} | undefined` : `data?: ${type}`)
    }
    if (query.length) {
      const fields = query.map(p => `${property(p.name)}${p.required ? '' : '?'}: ${this.schemaToType(p.schema)}`)
      signature.push(`query${requiredQuery ? '' : '?'}: { ${fields.join('; ')} }`)
    }

    const response = Object.entries(operation.responses).find(([code]) => /^2\d\d$/.test(code))?.[1]
    const schema = response?.content?.['application/json']?.schema
    const result = schema && method !== 'HEAD' ? this.schemaToType(schema) : 'void'
    const args = [`\`${pathExpr}\``, `'${method}'`]
    if (body || query.length) args.push(body ? 'data' : 'undefined')
    if (query.length) args.push('query')
    const doc = [...new Set([operation.summary, operation.description])].filter(Boolean).join(' ')
    return `    /** ${comment(doc)} */
    ${name}: async (${signature.join(', ')}): Promise<${result}> => {
      return request<${result}>(${args.join(', ')})
    }`
  }

  /**
   * Generate operation ID from path and method
   */
  private generateOperationId(path: string, method: string): string {
    const parts = path.split('/').filter(Boolean)
    const cleanParts = parts.map(p => p.replace(/[{}]/g, ''))
    return method.toLowerCase() + cleanParts.map(p => capitalize(p)).join('')
  }

  /**
   * Generate the client factory function
   */
  generateClient(): string {
    return renderClient(this.generateOperations(), Object.values(this.spec.components?.securitySchemes ?? {}))
  }

  /**
   * Generate complete SDK code
   */
  generate(options?: SDKFromOpenAPIOptions): string {
    const parts: string[] = []

    // Header
    parts.push(`// Auto-generated TypeScript SDK from OpenAPI spec for ${comment(this.spec.info.title)}`)
    if (options?.packageName) parts.push(`// Package ${comment(options.packageName)}`)
    if (options?.includeTimestamp) {
      parts.push(`// Generated at: ${new Date().toISOString()}`)
    }
    parts.push(`// Do not edit manually`)
    parts.push('')

    // Types
    parts.push(this.generateTypes())

    // Client
    parts.push(this.generateClient())

    return parts.join('\n')
  }
}

/**
 * Generate SDK code from an OpenAPI specification
 * @param spec - OpenAPI 3.0 specification
 * @param options - Generation options
 */
export function generateSDKFromOpenAPI(
  spec: OpenAPISpec,
  options?: SDKFromOpenAPIOptions
): string {
  const generator = new SDKFromOpenAPIGenerator(spec)
  return generator.generate(options)
}
