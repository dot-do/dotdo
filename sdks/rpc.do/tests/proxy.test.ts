// $ Proxy Core Implementation Tests - TDD for rpc.do
// Tests nested proxy behavior, method path construction, and special namespaces

import { describe, it, expect, vi } from 'vitest'
import type { Transport } from '../transport/types'
import type { RPCMessage, RPCResponse } from '../types'

// ============================================================================
// Helper: Create a mock transport for testing
// ============================================================================

interface MockTransport extends Transport {
  send: ReturnType<typeof vi.fn>
}

function createMockTransport(
  sendImpl?: (message: RPCMessage) => Promise<RPCResponse>
): MockTransport {
  return {
    send: vi.fn(sendImpl ?? (() => Promise.resolve({ result: {} }))),
  }
}

// RPC client returns a dynamic Proxy with arbitrary property access; `any` is unavoidable
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type DynamicProxy = any

// ============================================================================
// Basic Proxy Method Invocation Tests
// ============================================================================

describe('$ Proxy core', () => {
  it('calls a flat method with one string argument instead of treating it as an entity', async () => {
    const transport = createMockTransport(async () => ({ result: 'Hello, World!' }))
    const { createClient } = await import('..')
    const client = createClient<{ greet(name: string): Promise<string> }>('http://test', { transport })

    expect(await client.greet('World')).toBe('Hello, World!')
    expect(transport.send).toHaveBeenCalledWith({ method: 'greet', args: ['World'] })
  })

  it('preserves the fetch wire format for both URL and options clients', async () => {
    const { createClient } = await import('..')
    const fetch = vi.fn(async () => Response.json({ name: 'Alice' }))
    vi.stubGlobal('fetch', fetch)
    try {
      const options = { url: 'https://test.local', correlationId: 'test-id' }
      type API = { users: { get(id: string): Promise<{ name: string }> } }
      for (const client of [createClient<API>(options), createClient<API>(options.url, options)]) {
        expect(await client.users.get('42')).toEqual({ name: 'Alice' })
        expect(fetch).toHaveBeenLastCalledWith('https://test.local/rpc', expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({ 'X-Correlation-ID': 'test-id' }),
          body: JSON.stringify({ method: 'users.get', args: ['42'] }),
        }))
      }
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('$.things.create() returns promise', async () => {
    const mockTransport = createMockTransport(() =>
      Promise.resolve({ result: { $id: '123' } })
    )
    const { createClient } = await import('..')

    const $: DynamicProxy = createClient('http://test', { transport: mockTransport })

    const result = await $.things.create({ $type: 'Customer' })
    expect(result.$id).toBe('123')
    expect(mockTransport.send).toHaveBeenCalledWith({
      method: 'things.create',
      args: [{ $type: 'Customer' }],
    })
  })

  it('$.Customer("id").getProfile() chains correctly', async () => {
    const mockTransport = createMockTransport(() =>
      Promise.resolve({ result: { name: 'Alice' } })
    )
    const { createClient } = await import('..')

    const $: DynamicProxy = createClient('http://test', { transport: mockTransport })

    const result = await $.Customer('cust-123').getProfile()
    expect(result.name).toBe('Alice')
    expect(mockTransport.send).toHaveBeenCalledWith({
      method: 'Customer.getProfile',
      args: ['cust-123'],
    })
  })

  it('uses the transport-only options form shown in the quick start', async () => {
    const { createClient } = await import('..')
    const transport = createMockTransport(async () => ({ result: 'ok' }))
    const client = createClient<{ greet(name: string): Promise<string> }>({ transport })
    expect(await client.greet('World')).toBe('ok')
    expect(transport.send).toHaveBeenCalledWith({ method: 'greet', args: ['World'] })
    expect(() => createClient({})).toThrow(/url or transport/)
  })

  it('preserves structured HTTP errors through the default fetch transport', async () => {
    const { createClient, NotFoundError } = await import('..')
    vi.stubGlobal('fetch', async () => Response.json({
      type: 'NotFoundError', message: 'No user', code: 'USER_MISSING',
    }, { status: 404 }))
    try {
      const client = createClient<{ lookup(): Promise<void> }>('https://test.local')
      await expect(client.lookup()).rejects.toBeInstanceOf(NotFoundError)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('nested property access builds method paths', async () => {
    const mockTransport = createMockTransport(() => Promise.resolve({ result: [] }))
    const { createClient } = await import('..')

    const $: DynamicProxy = createClient('http://test', { transport: mockTransport })

    await $.deeply.nested.namespace.method()
    expect(mockTransport.send).toHaveBeenCalledWith({
      method: 'deeply.nested.namespace.method',
      args: [],
    })
  })
})

// ============================================================================
// ID-Based Entity Access Tests
// ============================================================================

describe('$ Proxy entity access', () => {
  it('$.EntityType("id") binds ID for subsequent calls', async () => {
    const mockTransport = createMockTransport(() =>
      Promise.resolve({ result: { status: 'shipped' } })
    )
    const { createClient } = await import('..')

    const $: DynamicProxy = createClient('http://test', { transport: mockTransport })

    const result = await $.Order('order-456').getStatus()
    expect(result.status).toBe('shipped')
    expect(mockTransport.send).toHaveBeenCalledWith({
      method: 'Order.getStatus',
      args: ['order-456'],
    })
  })

  it('$.EntityType("id").nested.method() chains deeply', async () => {
    const mockTransport = createMockTransport(() =>
      Promise.resolve({ result: { items: [] } })
    )
    const { createClient } = await import('..')

    const $: DynamicProxy = createClient('http://test', { transport: mockTransport })

    await $.Cart('cart-789').items.list()
    expect(mockTransport.send).toHaveBeenCalledWith({
      method: 'Cart.items.list',
      args: ['cart-789'],
    })
  })

  it('multiple entity accesses are independent', async () => {
    const mockTransport = createMockTransport(() => Promise.resolve({ result: {} }))
    const { createClient } = await import('..')

    const $: DynamicProxy = createClient('http://test', { transport: mockTransport })

    await $.User('user-1').get()
    await $.User('user-2').get()

    expect(mockTransport.send).toHaveBeenCalledTimes(2)
    expect(mockTransport.send).toHaveBeenNthCalledWith(1, {
      method: 'User.get',
      args: ['user-1'],
    })
    expect(mockTransport.send).toHaveBeenNthCalledWith(2, {
      method: 'User.get',
      args: ['user-2'],
    })
  })
})

// ============================================================================
// Event Handler Tests ($.on namespace)
// ============================================================================

describe('client event and schedule registrations', () => {
  it('hands the full paths and handlers to the configured registrars without making RPC calls', async () => {
    const { createClient } = await import('..')
    const transport = createMockTransport()
    const registerEvent = vi.fn()
    const registerSchedule = vi.fn()
    const $: DynamicProxy = createClient({ transport, registerEvent, registerSchedule })
    const handler = vi.fn()
    $.on.Order.item.added(handler)
    $.every.hour(handler)
    $.every.Monday.at('9am')(handler)
    expect(registerEvent).toHaveBeenCalledWith(['Order', 'item', 'added'], handler)
    expect(registerSchedule).toHaveBeenNthCalledWith(1, ['hour'], handler)
    expect(registerSchedule).toHaveBeenNthCalledWith(2, ['Monday', 'at:9am'], handler)
    expect(transport.send).not.toHaveBeenCalled()
  })

  it('rejects unsupported registration rather than retaining unreachable callbacks', async () => {
    const { createClient } = await import('..')
    const $: DynamicProxy = createClient('http://test', { transport: createMockTransport() })
    expect(() => $.on.User.created(vi.fn())).toThrow(/registerEvent/)
    expect(() => $.every.Monday.at('9am')(vi.fn())).toThrow(/registerSchedule/)
  })
})

// ============================================================================
// Action DSL Tests ($.send, $.try, $.do)
// ============================================================================

describe('$ action durability levels', () => {
  it('$.send(event) fires event (fire-and-forget)', async () => {
    const mockTransport = createMockTransport(() => Promise.resolve({ result: { sent: true } }))
    const { createClient } = await import('..')

    const $: DynamicProxy = createClient('http://test', { transport: mockTransport })

    await $.send({ type: 'notification', to: 'user@example.com' })
    expect(mockTransport.send).toHaveBeenCalledWith({
      method: 'send',
      args: [{ type: 'notification', to: 'user@example.com' }],
    })
  })

  it('$.try(action) attempts action once', async () => {
    const mockTransport = createMockTransport(() => Promise.resolve({ result: { tried: true } }))
    const { createClient } = await import('..')

    const $: DynamicProxy = createClient('http://test', { transport: mockTransport })

    await $.try({ action: 'process-payment' })
    expect(mockTransport.send).toHaveBeenCalledWith({
      method: 'try',
      args: [{ action: 'process-payment' }],
    })
  })

  it('$.do(action) executes durably with retries', async () => {
    const mockTransport = createMockTransport(() => Promise.resolve({ result: { done: true } }))
    const { createClient } = await import('..')

    const $: DynamicProxy = createClient('http://test', { transport: mockTransport })

    await $.do({ action: 'send-email', to: 'user@example.com' })
    expect(mockTransport.send).toHaveBeenCalledWith({
      method: 'do',
      args: [{ action: 'send-email', to: 'user@example.com' }],
    })
  })
})

// ============================================================================
// Proxy Edge Cases Tests
// ============================================================================

describe('$ Proxy edge cases', () => {
  it('proxy is not thenable (prevents auto-await issues)', async () => {
    const mockTransport = createMockTransport()
    const { createClient } = await import('..')

    const $: DynamicProxy = createClient('http://test', { transport: mockTransport })

    // then/catch/finally should be undefined to prevent Promise detection
    expect(($ as Record<string, unknown>)['then']).toBeUndefined()
    expect(($ as Record<string, unknown>)['catch']).toBeUndefined()
    expect(($ as Record<string, unknown>)['finally']).toBeUndefined()
  })

  it('nested proxies are also not thenable', async () => {
    const mockTransport = createMockTransport()
    const { createClient } = await import('..')

    const $: DynamicProxy = createClient('http://test', { transport: mockTransport })

    const nested = $.some.nested.path
    expect((nested as Record<string, unknown>)['then']).toBeUndefined()
  })

  it('symbol properties return undefined', async () => {
    const mockTransport = createMockTransport()
    const { createClient } = await import('..')

    const $: DynamicProxy = createClient('http://test', { transport: mockTransport })

    expect(($ as Record<symbol, unknown>)[Symbol.iterator]).toBeUndefined()
    expect(($ as Record<symbol, unknown>)[Symbol.toStringTag]).toBeUndefined()
  })

  it('empty method call sends empty params', async () => {
    const mockTransport = createMockTransport(() => Promise.resolve({ result: 'ok' }))
    const { createClient } = await import('..')

    const $: DynamicProxy = createClient('http://test', { transport: mockTransport })

    await $.noArgs()
    expect(mockTransport.send).toHaveBeenCalledWith({
      method: 'noArgs',
      args: [],
    })
  })

  it('multiple arguments are passed correctly', async () => {
    const mockTransport = createMockTransport(() => Promise.resolve({ result: {} }))
    const { createClient } = await import('..')

    const $: DynamicProxy = createClient('http://test', { transport: mockTransport })

    await $.math.add(1, 2, 3)
    expect(mockTransport.send).toHaveBeenCalledWith({
      method: 'math.add',
      args: [1, 2, 3],
    })
  })
})

// ============================================================================
// Proxy Caching Tests
// ============================================================================

describe('$ Proxy caching', () => {
  it('returns same proxy instance for same path', async () => {
    const mockTransport = createMockTransport()
    const { createClient } = await import('..')

    const $: DynamicProxy = createClient('http://test', { transport: mockTransport })

    // Same path should return same proxy (cached)
    const users1 = $.users
    const users2 = $.users
    expect(users1).toBe(users2)

    // Nested paths should also be cached
    const create1 = $.users.create
    const create2 = $.users.create
    expect(create1).toBe(create2)
  })

  it('entity-bound proxies are NOT cached (IDs are dynamic)', async () => {
    const mockTransport = createMockTransport(() => Promise.resolve({ result: {} }))
    const { createClient } = await import('..')

    const $: DynamicProxy = createClient('http://test', { transport: mockTransport })

    // Different IDs should return different proxy instances
    const user1 = $.User('user-1')
    const user2 = $.User('user-2')
    expect(user1).not.toBe(user2)
  })

  it('$.on namespace is cached', async () => {
    const mockTransport = createMockTransport()
    const { createClient } = await import('..')

    const $: DynamicProxy = createClient('http://test', { transport: mockTransport })

    const on1 = $.on
    const on2 = $.on
    expect(on1).toBe(on2)

    const customerOn1 = $.on.Customer
    const customerOn2 = $.on.Customer
    expect(customerOn1).toBe(customerOn2)
  })

  it('$.every namespace is cached', async () => {
    const mockTransport = createMockTransport()
    const { createClient } = await import('..')

    const $: DynamicProxy = createClient('http://test', { transport: mockTransport })

    const every1 = $.every
    const every2 = $.every
    expect(every1).toBe(every2)

    const everyDay1 = $.every.day
    const everyDay2 = $.every.day
    expect(everyDay1).toBe(everyDay2)
  })
})

// ============================================================================
// Transport Integration Tests
// ============================================================================

describe('$ Proxy with transport', () => {
  it('unwraps result from RPCResponse', async () => {
    const mockTransport = createMockTransport(() =>
      Promise.resolve({ result: { unwrapped: 'value' } })
    )
    const { createClient } = await import('..')

    const $: DynamicProxy = createClient('http://test', { transport: mockTransport })

    const result = await $.test()
    expect(result).toEqual({ unwrapped: 'value' })
  })

  it('throws on error response', async () => {
    const mockTransport = createMockTransport(() =>
      Promise.resolve({
        error: {
          type: 'NotFoundError',
          code: 'NOT_FOUND',
          message: 'Resource not found',
        },
      })
    )
    const { createClient } = await import('..')

    const $: DynamicProxy = createClient('http://test', { transport: mockTransport })

    await expect($.notFound()).rejects.toThrow('Resource not found')
  })

  it('supports multiple requests in sequence', async () => {
    let callCount = 0
    const mockTransport = createMockTransport(() => {
      callCount++
      return Promise.resolve({ result: { call: callCount } })
    })
    const { createClient } = await import('..')

    const $: DynamicProxy = createClient('http://test', { transport: mockTransport })

    const result1 = await $.first()
    const result2 = await $.second()

    expect(result1).toEqual({ call: 1 })
    expect(result2).toEqual({ call: 2 })
  })
})
