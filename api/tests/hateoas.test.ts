import { describe, it, expect } from 'vitest'
import {
  generateLinks,
  generateCollectionLinks,
  withLinks,
  withCollectionLinks,
  createCollectionResponse,
  withEmbedded,
  generateRelatedLinks,
  generateAPIRootLinks,
  generateAPIRoot,
  generateErrorLinks,
  createErrorResponse
} from '../hateoas'
import { expectValidLink } from '../../test-utils'

describe('HATEOAS Link Generation', () => {
  const baseUrl = 'https://api.example.com'

  describe('generateLinks', () => {
    it('should generate standard CRUD links', () => {
      const links = generateLinks('users', '123', baseUrl)

      expectValidLink(links.self, 'self', 'GET')
      expect(links.self.href).toBe('https://api.example.com/users/123')
      // RFC 8288 uses 'edit' relation for update operations
      expectValidLink(links.update, 'edit', 'PUT')
      expect(links.update.href).toBe('https://api.example.com/users/123')
      expectValidLink(links.delete, 'delete', 'DELETE')
      expectValidLink(links.collection, 'collection', 'GET')
      expect(links.collection.href).toBe('https://api.example.com/users')
      // New links: 'up' for parent navigation and 'canonical' for canonical URL
      expectValidLink(links.up, 'up', 'GET')
      expect(links.up.href).toBe('https://api.example.com/users')
      expectValidLink(links.canonical, 'canonical', 'GET')
      expect(links.canonical.href).toBe('https://api.example.com/users/123')
    })

    it('should include relation links', () => {
      const links = generateLinks('users', '123', baseUrl, {
        relations: {
          orders: { resource: 'orders', type: 'hasMany' },
          profile: { resource: 'profiles', type: 'hasOne' }
        }
      })

      expect(links.orders.href).toBe('https://api.example.com/users/123/orders')
      expect(links.orders.rel).toBe('related')  // hasMany uses 'related'
      expect(links.profile.href).toBe('https://api.example.com/users/123/profile')
      expect(links.profile.rel).toBe('item')  // hasOne uses 'item'
    })

    it('should include action links', () => {
      const links = generateLinks('users', '123', baseUrl, {
        actions: ['activate', 'deactivate']
      })

      expect(links.activate.href).toBe('https://api.example.com/users/123/activate')
      expect(links.activate.method).toBe('POST')
      expect(links.deactivate.href).toBe('https://api.example.com/users/123/deactivate')
    })

    it('should include PATCH link by default', () => {
      const links = generateLinks('users', '123', baseUrl)

      expect(links.patch).toBeDefined()
      expect(links.patch.method).toBe('PATCH')
      expect(links.patch.rel).toBe('edit')
    })

    it('should include schema link when provided', () => {
      const links = generateLinks('users', '123', baseUrl, {
        schemaPath: '/openapi.json#/components/schemas/User'
      })

      expect(links.describedby).toBeDefined()
      expect(links.describedby.rel).toBe('describedby')
    })
  })

  describe('generateCollectionLinks', () => {
    it('should generate basic collection links', () => {
      const links = generateCollectionLinks('users', baseUrl)

      expect(links.self.href).toContain('users')
      expect(links.create.href).toBe('https://api.example.com/users')
      expect(links.create.method).toBe('POST')
      expect(links.create.rel).toBe('create-form')  // RFC 8288
    })

    it('should include item link template', () => {
      const links = generateCollectionLinks('users', baseUrl)

      expect(links.item).toBeDefined()
      expect(links.item.href).toBe('https://api.example.com/users/{id}')
      expect(links.item.templated).toBe(true)
    })

    it('should include search link template', () => {
      const links = generateCollectionLinks('users', baseUrl)

      expect(links.search).toBeDefined()
      expect(links.search.templated).toBe(true)
      expect(links.search.rel).toBe('search')
    })

    it('should include pagination links', () => {
      const links = generateCollectionLinks('users', baseUrl, {
        page: 2,
        limit: 10,
        total: 50
      })

      expect(links.prev.href).toContain('page=1')
      expect(links.next.href).toContain('page=3')
      expect(links.first.href).toContain('page=1')
      expect(links.last.href).toContain('page=5')
    })

    it('should not include prev on first page', () => {
      const links = generateCollectionLinks('users', baseUrl, {
        page: 1,
        limit: 10,
        total: 50
      })

      expect(links.prev).toBeUndefined()
      expect(links.next).toBeDefined()
    })

    it('should not include next on last page', () => {
      const links = generateCollectionLinks('users', baseUrl, {
        page: 5,
        limit: 10,
        total: 50
      })

      expect(links.prev).toBeDefined()
      expect(links.next).toBeUndefined()
    })

    it('should support cursor-based pagination', () => {
      const links = generateCollectionLinks('users', baseUrl, {
        nextCursor: 'eyJpZCI6MTAwfQ==',
        limit: 20
      })

      expect(links.next).toBeDefined()
      expect(links.next.href).toContain('cursor=')
      expect(links.next.href).toContain('limit=20')
    })

    it('should include sort link when sortFields provided', () => {
      const links = generateCollectionLinks('users', baseUrl, {
        sortFields: ['name', 'createdAt']
      })

      expect(links.sort).toBeDefined()
      expect(links.sort.templated).toBe(true)
      expect(links.sort.title).toContain('name')
      expect(links.sort.title).toContain('createdAt')
    })

    it('should include filter link when filterFields provided', () => {
      const links = generateCollectionLinks('users', baseUrl, {
        filterFields: ['status', 'role']
      })

      expect(links.filter).toBeDefined()
      expect(links.filter.templated).toBe(true)
      expect(links.filter.title).toContain('status')
      expect(links.filter.title).toContain('role')
    })
  })

  describe('withLinks', () => {
    it('should wrap data with links', () => {
      const data = { id: '123', name: 'Alice' }
      const links = generateLinks('users', '123', baseUrl)

      const result = withLinks(data, links)

      expect(result.data).toEqual(data)
      expect(result._links).toEqual(links)
    })
  })

  describe('withCollectionLinks', () => {
    it('should wrap collection items with individual links', () => {
      const items = [
        { id: '1', name: 'Alice' },
        { id: '2', name: 'Bob' }
      ]

      const result = withCollectionLinks(
        items,
        'users',
        baseUrl,
        (item) => item.id
      )

      expect(result.data).toHaveLength(2)
      expect(result.data[0]._links.self.href).toContain('/1')
      expect(result.data[1]._links.self.href).toContain('/2')
      expect(result._links.create).toBeDefined()
    })
  })

  describe('createCollectionResponse', () => {
    it('should create HAL-compliant collection response with _embedded', () => {
      const items = [
        { id: '1', name: 'Alice' },
        { id: '2', name: 'Bob' }
      ]

      const result = createCollectionResponse(
        items,
        'users',
        baseUrl,
        (item) => item.id,
        { page: 1, limit: 20, total: 100 }
      )

      expect(result.data).toEqual(items)
      expect(result._embedded).toBeDefined()
      expect(result._embedded!.items).toHaveLength(2)
      expect(result._embedded!.items[0]._links.self).toBeDefined()
      expect(result._meta).toBeDefined()
      expect(result._meta!.page).toBe(1)
      expect(result._meta!.total).toBe(100)
      expect(result._meta!.totalPages).toBe(5)
      expect(result._meta!.hasNext).toBe(true)
      expect(result._meta!.hasPrev).toBe(false)
    })
  })

  describe('withEmbedded', () => {
    it('should create response with embedded resources', () => {
      const order = { id: '123', total: 99.99 }
      const customer = { id: 'cust-1', name: 'Alice' }
      const orderLinks = generateLinks('orders', '123', baseUrl)
      const customerLinks = generateLinks('customers', 'cust-1', baseUrl)

      const result = withEmbedded(
        order,
        orderLinks,
        { customer: withLinks(customer, customerLinks) }
      )

      expect(result.data).toEqual(order)
      expect(result._links).toEqual(orderLinks)
      expect(result._embedded).toBeDefined()
      expect(result._embedded!.customer).toBeDefined()
    })
  })

  describe('generateRelatedLinks', () => {
    it('should generate links for hasMany relations', () => {
      const links = generateRelatedLinks('users', '123', baseUrl, {
        orders: { resource: 'orders', type: 'hasMany' }
      })

      expect(links.orders.href).toBe('https://api.example.com/users/123/orders')
      expect(links.orders.rel).toBe('related')
    })

    it('should generate links for hasOne relations', () => {
      const links = generateRelatedLinks('users', '123', baseUrl, {
        profile: { resource: 'profiles', type: 'hasOne' }
      })

      expect(links.profile.href).toBe('https://api.example.com/users/123/profile')
      expect(links.profile.rel).toBe('item')
    })

    it('should generate links for belongsTo relations', () => {
      const links = generateRelatedLinks('orders', '123', baseUrl, {
        customer: { resource: 'customers', type: 'belongsTo', id: 'cust-456' }
      })

      expect(links.customer.href).toBe('https://api.example.com/customers/cust-456')
      expect(links.customer.rel).toBe('related')
    })
  })

  describe('generateAPIRootLinks', () => {
    it('should generate discoverable API root links', () => {
      const links = generateAPIRootLinks({
        baseUrl,
        resources: {
          users: { path: '/users', title: 'Users' },
          orders: { path: '/orders', title: 'Orders' }
        },
        openapi: { json: '/openapi.json' },
        docsPath: '/docs',
        healthPath: '/health'
      })

      expect(links.self.href).toBe('https://api.example.com/')
      expect(links.users.href).toBe('https://api.example.com/users')
      expect(links.users.rel).toBe('collection')
      expect(links.orders.href).toBe('https://api.example.com/orders')
      expect(links.describedby.href).toBe('https://api.example.com/openapi.json')
      expect(links.help.href).toBe('https://api.example.com/docs')
      expect(links.health.href).toBe('https://api.example.com/health')
    })
  })

  describe('generateAPIRoot', () => {
    it('should generate complete API root response', () => {
      const root = generateAPIRoot({
        name: 'My API',
        version: '2.0.0',
        description: 'My awesome API',
        baseUrl
      })

      expect(root.name).toBe('My API')
      expect(root.version).toBe('2.0.0')
      expect(root.description).toBe('My awesome API')
      expect(root._links.self).toBeDefined()
    })
  })

  describe('generateErrorLinks', () => {
    it('should generate error response links', () => {
      const links = generateErrorLinks(baseUrl, {
        docsPath: '/docs',
        healthPath: '/health'
      })

      expect(links.root.href).toBe('https://api.example.com/')
      expect(links.root.rel).toBe('up')
      expect(links.help.href).toBe('https://api.example.com/docs')
      expect(links.health.href).toBe('https://api.example.com/health')
    })
  })

  describe('createErrorResponse', () => {
    it('should create error response with links', () => {
      const error = createErrorResponse(
        'Not Found',
        404,
        baseUrl,
        { requestId: 'req-123', docsPath: '/docs' }
      )

      expect(error.error).toBe('Not Found')
      expect(error.status).toBe(404)
      expect(error.requestId).toBe('req-123')
      expect(error._links).toBeDefined()
      expect(error._links!.root).toBeDefined()
      expect(error._links!.help).toBeDefined()
    })
  })
})
