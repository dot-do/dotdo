import { describe, it, expect, vi } from 'vitest'
import { compileClient } from './compiled-client'
import { generateSDK, SDKGenerator } from '../codegen/sdk'
import { defineResource, type ResourceDefinition } from '../resource'
import { z } from 'zod'

describe('SDK Generation', () => {
  const customerSchema = z.object({
    $id: z.string(),
    name: z.string(),
    email: z.string(),
    plan: z.string().optional()
  })

  const orderSchema = z.object({
    $id: z.string(),
    customerId: z.string(),
    total: z.number(),
    status: z.string()
  })

  const customerResource: ResourceDefinition<z.infer<typeof customerSchema>> = {
    name: 'customers',
    schema: customerSchema,
    fields: {
      name: { type: 'string', required: true },
      email: { type: 'string', required: true },
      plan: { type: 'string', required: false }
    },
    relations: {
      orders: { type: 'hasMany', resource: 'orders' }
    },
    actions: {
      upgrade: {
        method: 'POST',
        handler: async () => ({})
      },
      downgrade: {
        method: 'POST',
        handler: async () => ({})
      }
    }
  }

  const orderResource: ResourceDefinition<z.infer<typeof orderSchema>> = {
    name: 'orders',
    schema: orderSchema,
    fields: {
      customerId: { type: 'string', required: true },
      total: { type: 'number', required: true },
      status: { type: 'string', required: true }
    },
    relations: {
      customer: { type: 'belongsTo', resource: 'customers' }
    }
  }

  describe('generateSDK', () => {
    it('uses the declared paths and optional fields for named resources and GET actions', async () => {
      const resource = defineResource('Work-items')
        .fields({ nickname: { type: 'string' } })
        .actions({ 'read-status': { method: 'GET', path: '/by-id/:id{.+}/status', handler: async () => ({}) } })
        .build()
      const code = generateSDK([resource])
      expect(code).toContain('interface WorkItem')
      expect(code).toContain('nickname?: string')
      const urls: string[] = []
      const createClient = compileClient(code, async (input, init) => {
        const request = new Request(input, init)
        urls.push(request.url)
        expect(request.body).toBeNull()
        return Response.json([])
      })
      const items = createClient({ baseUrl: 'https://example.test' })['Work-items']
      await items.list()
      await items('A/B')['read-status']({ detail: 1 })
      expect(urls).toEqual(['https://example.test/work-items', 'https://example.test/by-id/A%2FB/status?detail=1'])
    })

    it('compiles resource names that would shadow built-in client types', () => {
      const resources = ['records', 'promises', 'dates', 'arrays'].map(name =>
        defineResource(name).fields({ created: { type: 'date' } }).build()
      )
      const client = compileClient(generateSDK(resources), vi.fn())({ baseUrl: 'https://example.test' })
      expect(client.records.list).toBeTypeOf('function')
    })

    it('keeps resource type names distinct from each other and reserves instance methods', () => {
      const invoices = defineResource('Invoices').fields({ amount: { type: 'number' } }).build()
      expect(generateSDK([invoices])).toContain('interface Invoice {')
      expect(() => generateSDK([invoices, { ...invoices, name: 'Invoice' }])).toThrow(/Duplicate SDK name Invoice/)
      const duplicate = defineResource('Customers')
        .actions({ get: { method: 'GET', handler: async () => ({}) } })
        .build()
      expect(() => generateSDK([duplicate])).toThrow(/Duplicate SDK name get/)
    })

    it('compiles and invokes resource relations and actions', async () => {
      const fetch = vi.fn(async () => Response.json({ data: [{ total: 42 }] }))
      const createClient = compileClient(generateSDK([customerResource, orderResource]), fetch)
      const client = createClient({ baseUrl: 'https://example.test', apiKey: 'test-key' })
      expect(await client.customers('A/B').orders.list()).toEqual([{ total: 42 }])
      await client.customers('A/B').upgrade({ plan: 'pro' })
      expect(fetch).toHaveBeenCalledWith('https://example.test/customers/A%2FB/orders', expect.objectContaining({
        method: 'GET', headers: expect.objectContaining({ Authorization: 'Bearer test-key' })
      }))
      expect(fetch).toHaveBeenCalledWith('https://example.test/customers/A%2FB/upgrade', expect.objectContaining({
        method: 'POST', body: JSON.stringify({ plan: 'pro' })
      }))
    })

    it('should generate TypeScript SDK code from resources', () => {
      const sdkCode = generateSDK([customerResource, orderResource])

      expect(sdkCode).toContain('interface Customer')
      expect(sdkCode).toContain('interface Order')
      expect(sdkCode).toContain('export function createClient')
    })

    it('should include CRUD methods for each resource', () => {
      const sdkCode = generateSDK([customerResource])

      const client = compileClient(sdkCode, vi.fn())({ baseUrl: 'https://example.test' })
      for (const method of ['list', 'get', 'create', 'update', 'delete']) {
        expect(client.customers[method]).toBeTypeOf('function')
      }
    })

    it('should include relation traversal methods', () => {
      const sdkCode = generateSDK([customerResource])

      // Should support customers(id).orders.list()
      expect(sdkCode).toContain('orders')
    })

    it('should include custom action methods', () => {
      const sdkCode = generateSDK([customerResource])

      expect(sdkCode).toContain('upgrade')
      expect(sdkCode).toContain('downgrade')
    })

    it('should generate type-safe interfaces matching schemas', () => {
      const sdkCode = generateSDK([customerResource])

      expect(sdkCode).toContain('$id: string')
      expect(sdkCode).toContain('name: string')
      expect(sdkCode).toContain('email: string')
      expect(sdkCode).toContain('plan?: string')
    })

    it('should include error handling types', () => {
      const sdkCode = generateSDK([customerResource])

      expect(sdkCode).toContain('APIError')
    })

    it('should support both output to string and file', () => {
      const sdkCode = generateSDK([customerResource], { output: 'string' })
      expect(typeof sdkCode).toBe('string')
    })
  })

  describe('SDKGenerator class', () => {
    it('should generate types from resource definitions', () => {
      const generator = new SDKGenerator([customerResource])
      const types = generator.generateTypes()

      expect(types).toContain('interface Customer')
      expect(types).toContain('$id: string')
      expect(types).toContain('name: string')
      expect(types).toContain('email: string')
    })

    it('should generate client factory function', () => {
      const generator = new SDKGenerator([customerResource])
      const client = generator.generateClient()

      expect(client).toContain('createClient')
      expect(client).toContain('baseUrl')
      expect(client).toContain('apiKey')
    })

    it('should generate CRUD methods for a resource', () => {
      const generator = new SDKGenerator([customerResource])
      const methods = generator.generateMethods(customerResource)

      expect(methods).toContain('list(')
      expect(methods).toContain('get(id: string)')
      expect(methods).toContain('create(data:')
      expect(methods).toContain('update(id: string, data:')
      expect(methods).toContain('delete(id: string)')
    })

    it('should generate relation methods', () => {
      const generator = new SDKGenerator([customerResource])
      const methods = generator.generateMethods(customerResource)

      expect(methods).toContain('orders')
    })

    it('should generate action methods', () => {
      const generator = new SDKGenerator([customerResource])
      const methods = generator.generateMethods(customerResource)

      expect(methods).toContain('upgrade')
      expect(methods).toContain('downgrade')
    })

    it('should generate JSDoc comments', () => {
      const generator = new SDKGenerator([customerResource])
      const code = generator.generate()

      expect(code).toContain('/**')
      expect(code).toContain('*/')
      expect(code).toContain('@param')
    })

    it('should handle optional fields correctly', () => {
      const generator = new SDKGenerator([customerResource])
      const types = generator.generateTypes()

      expect(types).toContain('plan?: string')
    })

    it('should generate proper TypeScript types from Zod schema', () => {
      const generator = new SDKGenerator([orderResource])
      const types = generator.generateTypes()

      expect(types).toContain('interface Order')
      expect(types).toContain('customerId: string')
      expect(types).toContain('total: number')
      expect(types).toContain('status: string')
    })
  })

  describe('Generated SDK structure', () => {
    it('should export createClient function', () => {
      const sdkCode = generateSDK([customerResource])

      expect(sdkCode).toContain('export function createClient')
      expect(sdkCode).toContain('baseUrl: string')
    })

    it('should return resource methods from createClient', () => {
      const sdkCode = generateSDK([customerResource])

      expect(sdkCode).toContain('customers:')
      expect(sdkCode).toMatch(/return\s*{[\s\S]*customers:/)
    })

    it('should include headers configuration', () => {
      const sdkCode = generateSDK([customerResource])

      expect(sdkCode).toContain('apiKey')
      expect(sdkCode).toContain('headers')
      expect(sdkCode).toContain('Authorization')
    })

    it('should include request helper function', () => {
      const sdkCode = generateSDK([customerResource])

      expect(sdkCode).toContain('async function request')
      expect(sdkCode).toContain('fetch')
    })

    it('should handle API errors properly', () => {
      const sdkCode = generateSDK([customerResource])

      expect(sdkCode).toContain('throw new APIError')
      expect(sdkCode).toContain('class APIError extends Error')
    })
  })

  describe('Type safety', () => {
    it('should generate input types for create operations', () => {
      const sdkCode = generateSDK([customerResource])

      // Create should accept partial data without $id
      expect(sdkCode).toMatch(/create.*Omit<Customer.*\$id/)
    })

    it('should generate input types for update operations', () => {
      const sdkCode = generateSDK([customerResource])

      // Update should accept partial data
      expect(sdkCode).toMatch(/update.*Partial</)
    })

    it('should generate return types for all methods', () => {
      const sdkCode = generateSDK([customerResource])

      expect(sdkCode).toContain('Promise<Customer>')
      expect(sdkCode).toContain('Promise<Customer[]>')
      expect(sdkCode).toContain('Promise<void>')
    })
  })

  describe('Relation handling', () => {
    it('should generate nested resource access for hasMany relations', () => {
      const sdkCode = generateSDK([customerResource, orderResource])

      // Should support: customers(id).orders.list()
      expect(sdkCode).toContain('orders:')
    })

    it('should generate nested resource access for belongsTo relations', () => {
      const sdkCode = generateSDK([customerResource, orderResource])

      // Should support: orders(id).customer.get()
      expect(sdkCode).toContain('customer:')
    })
  })

  describe('Action handling', () => {
    it('should generate action methods with correct HTTP method', () => {
      const sdkCode = generateSDK([customerResource])

      // Actions should POST to the action endpoint
      expect(sdkCode).toContain('upgrade')
      expect(sdkCode).toContain('POST')
    })

    it('should accept parameters for actions', () => {
      const resourceWithParams: ResourceDefinition<any> = {
        ...customerResource,
        actions: {
          upgrade: {
            method: 'POST',
            handler: async () => ({})
          }
        }
      }

      const sdkCode = generateSDK([resourceWithParams])

      expect(sdkCode).toContain('upgrade')
    })
  })

  describe('Output options', () => {
    it('should support string output', () => {
      const result = generateSDK([customerResource], { output: 'string' })
      expect(typeof result).toBe('string')
    })

    it('should support tree-shaking with named exports', () => {
      const sdkCode = generateSDK([customerResource])

      // Each resource should be independently importable
      expect(sdkCode).toContain('export')
    })
  })
})
