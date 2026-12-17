import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { MockAgent, setGlobalDispatcher, getGlobalDispatcher } from 'undici'
import { createDataClient, type DataClient } from '../data'

// Store original dispatcher
const originalDispatcher = getGlobalDispatcher()

// Mock WebSocket
class MockWebSocket {
  static readonly OPEN = 1
  public readyState = MockWebSocket.OPEN
  public onopen: ((event: Event) => void) | null = null
  public onclose: ((event: CloseEvent) => void) | null = null
  public onmessage: ((event: MessageEvent) => void) | null = null
  public onerror: ((event: Event) => void) | null = null
  public sentMessages: string[] = []
  static instances: MockWebSocket[] = []

  constructor(public url: string) {
    MockWebSocket.instances.push(this)
    // Simulate async connection
    setTimeout(() => {
      if (this.onopen) {
        this.onopen(new Event('open'))
      }
    }, 0)
  }

  send(data: string) {
    if (this.readyState !== 1) {
      throw new Error('WebSocket is not open')
    }
    this.sentMessages.push(data)
  }

  close() {
    this.readyState = 3 // CLOSED
    if (this.onclose) {
      this.onclose(new Event('close') as CloseEvent)
    }
  }

  // Simulate receiving a message from server
  simulateMessage(data: unknown) {
    if (this.onmessage) {
      this.onmessage(new MessageEvent('message', { data: JSON.stringify(data) }))
    }
  }

  // Simulate error
  simulateError() {
    if (this.onerror) {
      this.onerror(new Event('error'))
    }
  }

  static getLatest(): MockWebSocket | undefined {
    return this.instances[this.instances.length - 1]
  }

  static reset() {
    this.instances = []
  }
}

// Store original WebSocket
const OriginalWebSocket = global.WebSocket

describe('Data Layer - REST Mode', () => {
  let client: DataClient
  let mockAgent: MockAgent
  let mockPool: ReturnType<MockAgent['get']>

  beforeEach(() => {
    mockAgent = new MockAgent()
    mockAgent.disableNetConnect()
    setGlobalDispatcher(mockAgent)
    mockPool = mockAgent.get('https://api.test.dotdo.dev')

    client = createDataClient({
      mode: 'rest',
      baseUrl: 'https://api.test.dotdo.dev',
    })
  })

  afterEach(async () => {
    setGlobalDispatcher(originalDispatcher)
    await mockAgent.close()
  })

  it('should fetch data via HTTP GET', async () => {
    const mockData = { $id: '1', $type: 'Customer', name: 'Alice' }

    mockPool.intercept({
      path: '/customers/1',
      method: 'GET',
    }).reply(200, mockData)

    const result = await client.get('customers', '1')

    expect(result).toEqual(mockData)
  })

  it('should create data via HTTP POST', async () => {
    const newCustomer = { name: 'Bob' }
    const createdCustomer = { $id: '2', $type: 'Customer', ...newCustomer }

    mockPool.intercept({
      path: '/customers',
      method: 'POST',
    }).reply(201, createdCustomer)

    const result = await client.create('customers', newCustomer)

    expect(result).toEqual(createdCustomer)
  })

  it('should update data via HTTP PUT', async () => {
    const updates = { name: 'Alice Updated' }
    const updatedCustomer = { $id: '1', $type: 'Customer', ...updates }

    mockPool.intercept({
      path: '/customers/1',
      method: 'PUT',
    }).reply(200, updatedCustomer)

    const result = await client.update('customers', '1', updates)

    expect(result).toEqual(updatedCustomer)
  })

  it('should delete data via HTTP DELETE', async () => {
    mockPool.intercept({
      path: '/customers/1',
      method: 'DELETE',
    }).reply(204, {})

    await client.delete('customers', '1')
    mockAgent.assertNoPendingInterceptors()
  })

  it('treats ids as path segments on every REST operation', async () => {
    const id = 'C/D#8'
    const path = '/customers/C%2FD%238'
    const customer = { $id: id, $type: 'Customer' }
    mockPool.intercept({ path, method: 'GET' }).reply(200, customer)
    mockPool.intercept({ path, method: 'PUT' }).reply(200, customer)
    mockPool.intercept({ path, method: 'DELETE' }).reply(204, {})
    expect(await client.get('customers', id)).toEqual(customer)
    expect(await client.update('customers', id, {})).toEqual(customer)
    await client.delete('customers', id)
    mockAgent.assertNoPendingInterceptors()
  })

  it('should list data via HTTP GET', async () => {
    const mockList = [
      { $id: '1', $type: 'Customer', name: 'Alice' },
      { $id: '2', $type: 'Customer', name: 'Bob' },
    ]

    mockPool.intercept({
      path: '/customers',
      method: 'GET',
    }).reply(200, mockList)

    const result = await client.list('customers')

    expect(result).toEqual(mockList)
  })

  it('should throw on HTTP error', async () => {
    mockPool.intercept({
      path: '/customers/999',
      method: 'GET',
    }).reply(404, { error: 'Customer not found' })

    await expect(client.get('customers', '999')).rejects.toThrow()
  })
})

describe('Data Layer - TanStack DB Mode', () => {
  let client: DataClient
  let mockWs: MockWebSocket | undefined
  let mockAgent: MockAgent
  let mockPool: ReturnType<MockAgent['get']>

  beforeEach(() => {
    mockAgent = new MockAgent()
    mockAgent.disableNetConnect()
    setGlobalDispatcher(mockAgent)
    mockPool = mockAgent.get('https://api.test.dotdo.dev')

    // Reset mock WebSocket instances
    MockWebSocket.reset()

    // Replace global WebSocket with mock
    global.WebSocket = MockWebSocket as any

    client = createDataClient({
      mode: 'tanstack-db',
      baseUrl: 'wss://api.test.dotdo.dev',
    })

    // Get the latest created WebSocket instance
    mockWs = MockWebSocket.getLatest()
  })

  afterEach(async () => {
    // Restore original WebSocket
    global.WebSocket = OriginalWebSocket
    if (client) {
      client.disconnect()
    }
    MockWebSocket.reset()
    setGlobalDispatcher(originalDispatcher)
    await mockAgent.close()
  })

  it('should connect via WebSocket', async () => {
    // Wait for connection
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(mockWs).toBeDefined()
    expect(mockWs!.url).toBe('wss://api.test.dotdo.dev/sync')
    expect(mockWs!.readyState).toBe(1) // OPEN
  })

  it.each(['create', 'update'] as const)('sends %s over WebSocket', async (type) => {
    await new Promise(resolve => setTimeout(resolve, 0))
    const data = { name: 'Charlie' }
    const result = type === 'create'
      ? client.create('customers', data)
      : client.update('customers', '3', data)

    expect(mockWs!.sentMessages).toHaveLength(1)
    const request = JSON.parse(mockWs!.sentMessages[0]!)
    expect(request).toMatchObject({ type, resource: 'customers', data })
    if (type === 'update') expect(request.id).toBe('3')

    const customer = { $id: '3', $type: 'Customer', ...data }
    mockWs!.simulateMessage({ requestId: request.requestId, data: customer })
    expect(await result).toEqual(customer)
  })

  it('rejects a failed write without retrying over REST', async () => {
    const deletion = client.delete('customers', '3')
    const { requestId } = JSON.parse(mockWs!.sentMessages[0]!)
    mockWs!.simulateMessage({ requestId, error: 'server rejected write' })
    await expect(deletion).rejects.toThrow('server rejected write')
    const update = client.update('customers', '3', {})
    const request = JSON.parse(mockWs!.sentMessages[1]!)
    mockWs!.simulateMessage({ requestId: request.requestId, error: { message: 'bad update' } })
    await expect(update).rejects.toThrow('bad update')
  })

  it('rejects pending requests and does not reconnect after disconnect', async () => {
    await new Promise(resolve => setTimeout(resolve, 0))
    vi.useFakeTimers()
    try {
      const result = client.get('customers', '1')
      client.disconnect()
      await expect(result).rejects.toThrow('disconnected')
      expect(vi.getTimerCount()).toBe(0)
      await vi.advanceTimersByTimeAsync(30000)
      expect(MockWebSocket.instances).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancels a scheduled reconnect when switched to REST', async () => {
    vi.useFakeTimers()
    try {
      mockWs!.close()
      client.setMode('rest')
      await vi.advanceTimersByTimeAsync(30000)
      expect(MockWebSocket.instances).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('should support real-time updates via WebSocket broadcast', async () => {
    await new Promise((resolve) => setTimeout(resolve, 10))

    const updates: unknown[] = []
    client.onUpdate((update) => {
      updates.push(update)
    })

    // Simulate server broadcast
    mockWs!.simulateMessage({
      type: 'broadcast',
      resource: 'customers',
      id: '1',
      data: { $id: '1', $type: 'Customer', name: 'Alice Updated' },
    })

    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(updates).toHaveLength(1)
    expect(updates[0]).toEqual({
      type: 'broadcast',
      resource: 'customers',
      id: '1',
      data: { $id: '1', $type: 'Customer', name: 'Alice Updated' },
    })
  })

  it('should fallback to REST on WebSocket failure', async () => {
    // Simulate WebSocket error
    mockWs!.simulateError()
    mockWs!.close()

    await new Promise((resolve) => setTimeout(resolve, 10))

    // Should fall back to REST mode
    const mockData = { $id: '1', $type: 'Customer', name: 'Alice' }
    mockPool.intercept({
      path: '/customers/1',
      method: 'GET',
    }).reply(200, mockData)

    const result = await client.get('customers', '1')

    expect(result).toEqual(mockData)
  })
})

describe('Data Layer - Mode Switching', () => {
  let mockAgent: MockAgent

  beforeEach(() => {
    MockWebSocket.reset()
    mockAgent = new MockAgent()
    mockAgent.disableNetConnect()
    setGlobalDispatcher(mockAgent)
  })

  afterEach(async () => {
    global.WebSocket = OriginalWebSocket
    MockWebSocket.reset()
    setGlobalDispatcher(originalDispatcher)
    await mockAgent.close()
  })

  it('does not let an earlier mode overwrite data after a delayed REST write', async () => {
    global.WebSocket = MockWebSocket as any
    const baseUrl = 'https://api.test.dotdo.dev'
    const pool = mockAgent.get(baseUrl)
    const client = createDataClient({ mode: 'tanstack-db', baseUrl, cache: true })
    MockWebSocket.getLatest()!.readyState = 0
    const before = { $id: '1', $type: 'Customer', name: 'before' }
    const after = { ...before, name: 'after' }
    pool.intercept({ path: '/customers/1', method: 'PUT' }).reply(200, before).delay(30)
    pool.intercept({ path: '/customers/1', method: 'PUT' }).reply(200, after)
    const old = client.update('customers', '1', before)
    client.setMode('rest')
    await client.update('customers', '1', after)
    await old
    expect(await client.get('customers', '1')).toEqual(after)
  })

  it('should switch from REST to TanStack DB mode', async () => {
    global.WebSocket = MockWebSocket as any

    const client = createDataClient({
      mode: 'rest',
      baseUrl: 'https://api.test.dotdo.dev',
    })

    expect(client.getMode()).toBe('rest')

    const listener = vi.fn()
    client.onUpdate(listener)
    client.setMode('tanstack-db')

    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(client.getMode()).toBe('tanstack-db')
    const ws = MockWebSocket.getLatest()
    expect(ws?.url).toBe('wss://api.test.dotdo.dev/sync')
    const update = { type: 'broadcast', resource: 'customers', id: '123' }
    ws!.simulateMessage(update)
    expect(listener).toHaveBeenCalledWith(update)
    client.disconnect()
  })

  it('should switch from TanStack DB to REST mode', async () => {
    global.WebSocket = MockWebSocket as any

    const client = createDataClient({
      mode: 'tanstack-db',
      baseUrl: 'wss://api.test.dotdo.dev',
    })

    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(client.getMode()).toBe('tanstack-db')

    client.setMode('rest')

    expect(client.getMode()).toBe('rest')
    const ws = MockWebSocket.getLatest()
    expect(ws?.readyState).toBe(3) // CLOSED
    const customer = { $id: '1', $type: 'Customer' }
    mockAgent.get('https://api.test.dotdo.dev').intercept({ path: '/customers/1' }).reply(200, customer)
    expect(await client.get('customers', '1')).toEqual(customer)
  })
})

describe('Data Layer - Optimistic Updates', () => {
  let client: DataClient
  let mockAgent: MockAgent
  let mockPool: ReturnType<MockAgent['get']>

  beforeEach(() => {
    mockAgent = new MockAgent()
    mockAgent.disableNetConnect()
    setGlobalDispatcher(mockAgent)
    mockPool = mockAgent.get('https://api.test.dotdo.dev')

    client = createDataClient({
      mode: 'rest',
      baseUrl: 'https://api.test.dotdo.dev',
      optimistic: true,
    })
  })

  afterEach(async () => {
    setGlobalDispatcher(originalDispatcher)
    await mockAgent.close()
  })

  it('should return optimistic result immediately', async () => {
    const newCustomer = { name: 'Dave' }

    // Mock a slow response using undici's delay
    mockPool.intercept({
      path: '/customers',
      method: 'POST',
    }).reply(201, { $id: '4', $type: 'Customer', ...newCustomer }).delay(100)

    const result = await client.create('customers', newCustomer)

    // Should have optimistic ID
    expect(result.$id).toMatch(/^optimistic-/)
    expect(result['name']).toBe('Dave')
  })

  it('should update optimistic result when server responds', async () => {
    const newCustomer = { name: 'Eve' }

    // Wait for the real response to come back in the background
    const onUpdate = vi.fn()
    client.onUpdate(onUpdate)

    mockPool.intercept({
      path: '/customers',
      method: 'POST',
    }).reply(201, { $id: '5', $type: 'Customer', ...newCustomer }).delay(10)

    const result = await client.create('customers', newCustomer)

    // Should have optimistic ID
    expect(result.$id).toMatch(/^optimistic-/)
    expect(result['name']).toBe('Eve')

    await vi.waitFor(() => expect(onUpdate).toHaveBeenCalledWith({
      type: 'create', resource: 'customers', data: { $id: '5', $type: 'Customer', ...newCustomer },
    }))
  })
})

describe('Data Layer - Cache Invalidation', () => {
  let client: DataClient
  let mockAgent: MockAgent
  let mockPool: ReturnType<MockAgent['get']>

  beforeEach(() => {
    mockAgent = new MockAgent()
    mockAgent.disableNetConnect()
    setGlobalDispatcher(mockAgent)
    mockPool = mockAgent.get('https://api.test.dotdo.dev')

    client = createDataClient({
      mode: 'rest',
      baseUrl: 'https://api.test.dotdo.dev',
      cache: true,
    })
  })

  afterEach(async () => {
    setGlobalDispatcher(originalDispatcher)
    await mockAgent.close()
  })

  it('should cache GET requests', async () => {
    const mockData = { $id: '1', $type: 'Customer', name: 'Alice' }

    // Only intercept once - the second call should use cache
    mockPool.intercept({
      path: '/customers/1',
      method: 'GET',
    }).reply(200, mockData)

    const result1 = await client.get('customers', '1')
    result1['name'] = 'local edit'
    const result2 = await client.get('customers', '1')
    expect(result2).toEqual(mockData)
    result2['name'] = 'second local edit'
    expect(await client.get('customers', '1')).toEqual(mockData)
  })

  it('cannot overwrite a successful update with an older in-flight read', async () => {
    const before = { $id: '1', $type: 'Customer', name: 'before' }
    const after = { ...before, name: 'after' }
    mockPool.intercept({ path: '/customers/1', method: 'GET' }).reply(200, before).delay(30)
    mockPool.intercept({ path: '/customers/1', method: 'PUT' }).reply(200, after)
    const pending = client.get('customers', '1')
    await client.update('customers', '1', after)
    expect(await pending).toEqual(before)
    expect(await client.get('customers', '1')).toEqual(after)
  })

  it('should invalidate cache on update', async () => {
    const mockData = { $id: '1', $type: 'Customer', name: 'Alice' }
    const updatedData = { $id: '1', $type: 'Customer', name: 'Alice Updated' }

    mockPool.intercept({
      path: '/customers/1',
      method: 'GET',
    }).reply(200, mockData)

    mockPool.intercept({
      path: '/customers/1',
      method: 'PUT',
    }).reply(200, updatedData)

    await client.get('customers', '1')
    await client.update('customers', '1', { name: 'Alice Updated' })
    const result = await client.get('customers', '1')

    expect(result).toEqual(updatedData)
  })

  it('should invalidate cache on delete', async () => {
    const mockData = { $id: '1', $type: 'Customer', name: 'Alice' }

    mockPool.intercept({
      path: '/customers/1',
      method: 'GET',
    }).reply(200, mockData)

    mockPool.intercept({
      path: '/customers/1',
      method: 'DELETE',
    }).reply(204, {})

    mockPool.intercept({
      path: '/customers/1',
      method: 'GET',
    }).reply(404, { error: 'Not found' })

    await client.get('customers', '1')
    await client.delete('customers', '1')

    await expect(client.get('customers', '1')).rejects.toThrow()
  })

  it('should manually invalidate cache', async () => {
    const mockData = { $id: '1', $type: 'Customer', name: 'Alice' }

    // Intercept twice for the two GET requests
    mockPool.intercept({
      path: '/customers/1',
      method: 'GET',
    }).reply(200, mockData)

    mockPool.intercept({
      path: '/customers/1',
      method: 'GET',
    }).reply(200, mockData)

    await client.get('customers', '1')
    client.invalidateCache('customers', '1')
    await client.get('customers', '1')

    mockAgent.assertNoPendingInterceptors()
  })
})
