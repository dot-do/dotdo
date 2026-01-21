/**
 * @dotdo/api - HATEOAS Link Generation
 *
 * Provides utilities for generating hypermedia links following the
 * HAL (Hypertext Application Language) specification and IANA link relations.
 *
 * HATEOAS (Hypermedia as the Engine of Application State) enables
 * self-describing APIs where clients can discover available actions
 * and navigate resources through links.
 *
 * @see RFC 8288 (Web Linking)
 * @see RFC 5988 for standard link relations
 * @see https://www.iana.org/assignments/link-relations/link-relations.xhtml
 *
 * @module @dotdo/api/hateoas
 *
 * @example
 * ```typescript
 * import { generateLinks, withLinks } from '@dotdo/api'
 *
 * // Generate links for a single resource
 * const links = generateLinks('customers', 'cust-123', 'https://api.example.com', {
 *   relations: { orders: { resource: 'orders', type: 'hasMany' } }
 * })
 *
 * // Wrap data with HATEOAS links
 * const response = withLinks(customerData, links)
 * ```
 */

/**
 * HATEOAS link following HAL specification.
 * Represents a navigable link to a related resource or action.
 */
export interface Link {
  /** Target URI for the link */
  href: string
  /** Relationship type (self, collection, item, etc.) */
  rel: string
  /** HTTP method for the link action */
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  /** Human-readable title */
  title?: string
}

/**
 * Basic HATEOAS response wrapper with data and links.
 * @template T - The type of the data payload
 */
export interface HATEOASResponse<T> {
  /** The response data */
  data: T
  /** Navigable links for HATEOAS discoverability */
  _links: Record<string, Link>
}

/**
 * Configuration for resource link generation.
 */
export interface ResourceConfig {
  /** Base path for the resource (e.g., '/customers') */
  basePath: string
  /** Custom action names to generate links for */
  actions?: string[]
  /** Relationship definitions for related resource links */
  relations?: Record<string, { resource: string; type: 'hasOne' | 'hasMany' }>
}

/**
 * Generate HATEOAS links for a single resource.
 *
 * Creates standard CRUD links (self, update, delete, collection) plus
 * custom action and relation links based on the provided configuration.
 *
 * @param resource - Resource name (e.g., 'customers')
 * @param id - Resource identifier
 * @param baseUrl - API base URL (e.g., 'https://api.example.com')
 * @param config - Optional resource configuration
 * @returns Record of link name to Link definition
 *
 * @example
 * ```typescript
 * const links = generateLinks('customers', 'cust-123', 'https://api.example.com', {
 *   actions: ['archive', 'restore'],
 *   relations: { orders: { resource: 'orders', type: 'hasMany' } }
 * })
 * ```
 */
export function generateLinks(
  resource: string,
  id: string,
  baseUrl: string,
  config?: Partial<ResourceConfig>
): Record<string, Link> {
  const base = `${baseUrl}/${resource}`
  const links: Record<string, Link> = {
    self: {
      href: `${base}/${id}`,
      rel: 'self',
      method: 'GET',
      title: `Get ${resource}`
    },
    update: {
      href: `${base}/${id}`,
      rel: 'update',
      method: 'PUT',
      title: `Update ${resource}`
    },
    delete: {
      href: `${base}/${id}`,
      rel: 'delete',
      method: 'DELETE',
      title: `Delete ${resource}`
    },
    collection: {
      href: base,
      rel: 'collection',
      method: 'GET',
      title: `List all ${resource}`
    }
  }

  // Add relation links
  if (config?.relations) {
    for (const [name, _rel] of Object.entries(config.relations)) {
      links[name] = {
        href: `${base}/${id}/${name}`,
        rel: name,
        method: 'GET',
        title: `Get ${name} for ${resource}`
      }
    }
  }

  // Add custom action links
  if (config?.actions) {
    for (const action of config.actions) {
      links[action] = {
        href: `${base}/${id}/${action}`,
        rel: action,
        method: 'POST',
        title: `${action} ${resource}`
      }
    }
  }

  return links
}

/**
 * Generate HATEOAS links for a collection of resources.
 *
 * Creates self, create, and pagination links (prev, next, first, last)
 * based on the provided pagination options.
 *
 * @param resource - Resource name (e.g., 'customers')
 * @param baseUrl - API base URL (e.g., 'https://api.example.com')
 * @param options - Pagination options (page, limit, total)
 * @returns Record of link name to Link definition
 *
 * @example
 * ```typescript
 * const links = generateCollectionLinks('customers', 'https://api.example.com', {
 *   page: 2,
 *   limit: 20,
 *   total: 100
 * })
 * ```
 */
export function generateCollectionLinks(
  resource: string,
  baseUrl: string,
  options?: { page?: number; limit?: number; total?: number }
): Record<string, Link> {
  const base = `${baseUrl}/${resource}`
  const { page = 1, limit = 20, total } = options || {}

  const links: Record<string, Link> = {
    self: {
      href: `${base}?page=${page}&limit=${limit}`,
      rel: 'self',
      method: 'GET'
    },
    create: {
      href: base,
      rel: 'create',
      method: 'POST',
      title: `Create ${resource}`
    }
  }

  // Pagination links
  if (page > 1) {
    links['prev'] = {
      href: `${base}?page=${page - 1}&limit=${limit}`,
      rel: 'prev',
      method: 'GET'
    }
    links['first'] = {
      href: `${base}?page=1&limit=${limit}`,
      rel: 'first',
      method: 'GET'
    }
  }

  if (total && page * limit < total) {
    links['next'] = {
      href: `${base}?page=${page + 1}&limit=${limit}`,
      rel: 'next',
      method: 'GET'
    }
    links['last'] = {
      href: `${base}?page=${Math.ceil(total / limit)}&limit=${limit}`,
      rel: 'last',
      method: 'GET'
    }
  }

  return links
}

/**
 * Wrap data with HATEOAS links.
 *
 * Creates a standard HATEOAS response with data and navigation links.
 *
 * @template T - The type of the data payload
 * @param data - The data to wrap
 * @param links - Navigation links for the response
 * @returns HATEOASResponse with data and _links
 *
 * @example
 * ```typescript
 * const response = withLinks(customer, generateLinks('customers', customer.$id, baseUrl))
 * ```
 */
export function withLinks<T>(
  data: T,
  links: Record<string, Link>
): HATEOASResponse<T> {
  return { data, _links: links }
}

/**
 * Wrap a collection of items with HATEOAS links.
 *
 * Each item gets its own links, plus the collection gets pagination links.
 *
 * @template T - The type of each item
 * @param items - Array of items to wrap
 * @param resource - Resource name (e.g., 'customers')
 * @param baseUrl - API base URL
 * @param getId - Function to extract ID from each item
 * @param options - Pagination options
 * @returns HATEOASResponse with items (each with _links) and collection _links
 *
 * @example
 * ```typescript
 * const response = withCollectionLinks(
 *   customers,
 *   'customers',
 *   'https://api.example.com',
 *   (c) => c.$id,
 *   { page: 1, limit: 20, total: 100 }
 * )
 * ```
 */
export function withCollectionLinks<T>(
  items: T[],
  resource: string,
  baseUrl: string,
  getId: (item: T) => string,
  options?: { page?: number; limit?: number; total?: number }
): HATEOASResponse<Array<T & { _links: Record<string, Link> }>> {
  const itemsWithLinks = items.map(item => ({
    ...item,
    _links: generateLinks(resource, getId(item), baseUrl)
  }))

  return {
    data: itemsWithLinks,
    _links: generateCollectionLinks(resource, baseUrl, options)
  }
}
