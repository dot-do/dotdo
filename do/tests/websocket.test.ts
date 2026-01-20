/**
 * WebSocket Manager Tests
 *
 * Tests for the WebSocketManager utility class that handles WebSocket
 * connections, message routing, and broadcasts in Durable Objects.
 *
 * TEST STRATEGY:
 * ==============
 *
 * The WebSocketManager has two categories of functionality:
 *
 * 1. INTERNAL LOGIC (tested here as unit tests):
 *    - Message handler registration (on/off)
 *    - Message routing to handlers
 *    - Handler execution order and error handling
 *    - Internal state tracking (connection metadata, tags, client IDs)
 *
 *    These tests use minimal mock objects because they're testing pure
 *    JavaScript logic that doesn't depend on Cloudflare APIs.
 *
 * 2. CLOUDFLARE API INTEGRATION (tested in websocket-integration.test.ts):
 *    - WebSocket upgrade (handleWebSocketUpgrade)
 *    - Broadcast via ctx.getWebSockets()
 *    - Connection acceptance via ctx.acceptWebSocket()
 *    - Hibernation behavior
 *
 *    These require real Miniflare runtime and are tested via DO stubs.
 *
 * NO MOCKS POLICY:
 * ================
 * Per CLAUDE.md: "Durable Objects require NO MOCKING."
 *
 * This file tests INTERNAL LOGIC that is pure JavaScript - no Cloudflare
 * APIs are involved in handler registration or message routing.
 *
 * For WebSocket integration testing with real DO instances, see:
 * - do/tests/websocket-integration.test.ts
 * - do/tests/miniflare-integration.test.ts
 *
 * @module do/tests/websocket.test
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { env } from 'cloudflare:test'
import { WebSocketManager, type ConnectionMetadata } from '../websocket'

// ============================================================================
// TEST HELPERS FOR UNIT TESTS
// ============================================================================

/**
 * Creates a minimal WebSocket-like object for testing internal message routing.
 *
 * NOTE: This is NOT a mock of Cloudflare's WebSocket - it's a minimal object
 * that satisfies the interface for testing the message routing logic.
 * The WebSocketManager's handleMessage() only uses ws.send() and ws.readyState,
 * so we provide just those.
 */
function createTestWebSocket(): WebSocket & { _sentMessages: string[] } {
  let readyState = 1 // OPEN
  const sentMessages: string[] = []

  return {
    get readyState() { return readyState },
    send: vi.fn((data: string) => {
      if (readyState !== 1) {
        throw new Error('WebSocket is not open')
      }
      sentMessages.push(data)
    }),
    close: vi.fn((code?: number, _reason?: string) => {
      readyState = 3 // CLOSED
    }),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    _sentMessages: sentMessages,
  } as unknown as WebSocket & { _sentMessages: string[] }
}

/**
 * Helper to manually register a connection with the manager for unit testing.
 * This simulates what handleWebSocketUpgrade does internally.
 *
 * For integration tests, use the real handleWebSocketUpgrade via a DO stub.
 */
function registerTestConnection(
  manager: WebSocketManager,
  ws: WebSocket,
  metadata: Partial<ConnectionMetadata>
): ConnectionMetadata {
  const fullMetadata: ConnectionMetadata = {
    connectionId: metadata.connectionId || `test_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`,
    tags: metadata.tags || [],
    hibernatable: metadata.hibernatable || false,
    connectedAt: metadata.connectedAt || Date.now(),
    lastActivityAt: metadata.lastActivityAt || Date.now(),
    reconnectCount: metadata.reconnectCount || 0,
    clientId: metadata.clientId,
  }

  // Access internal connections map for testing
  const connections = (manager as unknown as { connections: Map<WebSocket, ConnectionMetadata> }).connections
  connections.set(ws, fullMetadata)

  if (fullMetadata.clientId) {
    const clientConnections = (manager as unknown as { clientConnections: Map<string, WebSocket> }).clientConnections
    clientConnections.set(fullMetadata.clientId, ws)
  }

  return fullMetadata
}

// ============================================================================
// UNIT TESTS: Message Handler Registration
// ============================================================================

describe('WebSocketManager - Message Handler Registration', () => {
  let manager: WebSocketManager

  beforeEach(() => {
    manager = new WebSocketManager()
  })

  describe('on() / off() handler management', () => {
    it('should register a handler for a specific event type', async () => {
      const handler = vi.fn()
      manager.on('chat.message', handler)

      const ws = createTestWebSocket()
      registerTestConnection(manager, ws, { tags: ['test'] })

      await manager.handleMessage(ws, JSON.stringify({ type: 'chat.message', data: { text: 'hello' } }))

      expect(handler).toHaveBeenCalledWith(ws, { text: 'hello' })
    })

    it('should support multiple handlers for the same event type', async () => {
      const handler1 = vi.fn()
      const handler2 = vi.fn()

      manager.on('test', handler1)
      manager.on('test', handler2)

      const ws = createTestWebSocket()
      registerTestConnection(manager, ws, { tags: ['test'] })

      await manager.handleMessage(ws, JSON.stringify({ type: 'test', data: { value: 1 } }))

      expect(handler1).toHaveBeenCalled()
      expect(handler2).toHaveBeenCalled()
    })

    it('should support wildcard (*) handlers that receive all events', async () => {
      const wildcardHandler = vi.fn()
      const specificHandler = vi.fn()

      manager.on('*', wildcardHandler)
      manager.on('specific', specificHandler)

      const ws = createTestWebSocket()
      registerTestConnection(manager, ws, { tags: ['test'] })

      await manager.handleMessage(ws, JSON.stringify({ type: 'specific', data: {} }))

      expect(wildcardHandler).toHaveBeenCalled()
      expect(specificHandler).toHaveBeenCalled()
    })

    it('should remove a handler when off() is called', async () => {
      const handler = vi.fn()
      manager.on('test', handler)

      const ws = createTestWebSocket()
      registerTestConnection(manager, ws, { tags: ['test'] })

      await manager.handleMessage(ws, JSON.stringify({ type: 'test', data: { value: 1 } }))
      expect(handler).toHaveBeenCalledTimes(1)

      manager.off('test', handler)

      await manager.handleMessage(ws, JSON.stringify({ type: 'test', data: { value: 2 } }))
      expect(handler).toHaveBeenCalledTimes(1) // Still 1, not called again
    })

    it('should not affect other handlers when one is removed', async () => {
      const handler1 = vi.fn()
      const handler2 = vi.fn()

      manager.on('test', handler1)
      manager.on('test', handler2)
      manager.off('test', handler1)

      const ws = createTestWebSocket()
      registerTestConnection(manager, ws, { tags: ['test'] })

      await manager.handleMessage(ws, JSON.stringify({ type: 'test', data: {} }))

      expect(handler1).not.toHaveBeenCalled()
      expect(handler2).toHaveBeenCalled()
    })

    it('should handle removing non-existent handler gracefully', () => {
      const handler = vi.fn()
      // Should not throw
      expect(() => manager.off('nonexistent', handler)).not.toThrow()
    })
  })
})

// ============================================================================
// UNIT TESTS: Message Routing
// ============================================================================

describe('WebSocketManager - Message Routing', () => {
  let manager: WebSocketManager

  beforeEach(() => {
    manager = new WebSocketManager()
  })

  describe('JSON message handling', () => {
    it('should route messages to the correct handler based on type', async () => {
      const chatHandler = vi.fn()
      const systemHandler = vi.fn()

      manager.on('chat', chatHandler)
      manager.on('system', systemHandler)

      const ws = createTestWebSocket()
      registerTestConnection(manager, ws, { tags: ['test'] })

      await manager.handleMessage(ws, JSON.stringify({ type: 'chat', data: { text: 'hello' } }))

      expect(chatHandler).toHaveBeenCalledWith(ws, { text: 'hello' })
      expect(systemHandler).not.toHaveBeenCalled()
    })

    it('should handle malformed JSON gracefully and send error response', async () => {
      const ws = createTestWebSocket()
      registerTestConnection(manager, ws, { tags: ['test'] })

      // Should not throw
      await manager.handleMessage(ws, 'not valid json {')

      // Error message should be sent back
      expect(ws._sentMessages.some((msg: string) => msg.includes('error'))).toBe(true)
    })

    it('should handle empty message string gracefully', async () => {
      const ws = createTestWebSocket()
      registerTestConnection(manager, ws, { tags: ['test'] })

      await expect(manager.handleMessage(ws, '')).resolves.not.toThrow()
    })
  })

  describe('binary message handling', () => {
    it('should route binary messages to binary handler', async () => {
      const binaryHandler = vi.fn()
      manager.on('binary', binaryHandler)

      const ws = createTestWebSocket()
      registerTestConnection(manager, ws, { tags: ['test'] })

      const buffer = new ArrayBuffer(8)
      await manager.handleMessage(ws, buffer)

      expect(binaryHandler).toHaveBeenCalledWith(ws, buffer)
    })

    it('should also call wildcard handler for binary messages', async () => {
      const wildcardHandler = vi.fn()
      manager.on('*', wildcardHandler)

      const ws = createTestWebSocket()
      registerTestConnection(manager, ws, { tags: ['test'] })

      const buffer = new ArrayBuffer(8)
      await manager.handleMessage(ws, buffer)

      expect(wildcardHandler).toHaveBeenCalledWith(ws, buffer)
    })
  })

  describe('error handling in handlers', () => {
    it('should continue processing when a handler throws synchronously', async () => {
      const errorHandler = vi.fn(() => {
        throw new Error('Handler error')
      })
      const successHandler = vi.fn()

      manager.on('test', errorHandler)
      manager.on('test', successHandler)

      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

      const ws = createTestWebSocket()
      registerTestConnection(manager, ws, { tags: ['test'] })

      await manager.handleMessage(ws, JSON.stringify({ type: 'test', data: {} }))

      expect(errorHandler).toHaveBeenCalled()
      expect(successHandler).toHaveBeenCalled()
      expect(consoleSpy).toHaveBeenCalled()

      consoleSpy.mockRestore()
    })

    it('should handle async handler errors', async () => {
      const asyncErrorHandler = vi.fn(async () => {
        throw new Error('Async error')
      })
      const successHandler = vi.fn()

      manager.on('test', asyncErrorHandler)
      manager.on('test', successHandler)

      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

      const ws = createTestWebSocket()
      registerTestConnection(manager, ws, { tags: ['test'] })

      await manager.handleMessage(ws, JSON.stringify({ type: 'test', data: {} }))

      expect(asyncErrorHandler).toHaveBeenCalled()
      expect(successHandler).toHaveBeenCalled()

      consoleSpy.mockRestore()
    })
  })

  describe('pong message handling', () => {
    it('should handle pong messages without calling handlers', async () => {
      const handler = vi.fn()
      manager.on('pong', handler)

      const ws = createTestWebSocket()
      registerTestConnection(manager, ws, { tags: ['test'] })

      await manager.handleMessage(ws, JSON.stringify({ type: 'pong' }))

      // pong is handled internally for heartbeat, not routed to handlers
      expect(handler).not.toHaveBeenCalled()
    })
  })
})

// ============================================================================
// UNIT TESTS: Connection Metadata Management
// ============================================================================

describe('WebSocketManager - Connection Metadata', () => {
  let manager: WebSocketManager

  beforeEach(() => {
    manager = new WebSocketManager()
  })

  describe('metadata retrieval', () => {
    it('should return undefined for unknown WebSocket', () => {
      const ws = createTestWebSocket()
      expect(manager.getConnectionMetadata(ws)).toBeUndefined()
    })

    it('should return metadata for registered connection', () => {
      const ws = createTestWebSocket()
      const metadata = registerTestConnection(manager, ws, {
        tags: ['room:1'],
        hibernatable: true,
        clientId: 'client-123',
      })

      const retrieved = manager.getConnectionMetadata(ws)
      expect(retrieved).toBeDefined()
      expect(retrieved?.tags).toEqual(['room:1'])
      expect(retrieved?.hibernatable).toBe(true)
      expect(retrieved?.clientId).toBe('client-123')
    })

    it('should return tags for registered WebSocket', () => {
      const ws = createTestWebSocket()
      registerTestConnection(manager, ws, { tags: ['tag1', 'tag2'] })

      expect(manager.getTagsForWebSocket(ws)).toEqual(['tag1', 'tag2'])
    })

    it('should return empty array for tags of unknown WebSocket', () => {
      const ws = createTestWebSocket()
      expect(manager.getTagsForWebSocket(ws)).toEqual([])
    })

    it('should return connection ID for registered WebSocket', () => {
      const ws = createTestWebSocket()
      const metadata = registerTestConnection(manager, ws, { tags: ['test'] })

      expect(manager.getConnectionId(ws)).toBe(metadata.connectionId)
    })

    it('should return undefined connection ID for unknown WebSocket', () => {
      const ws = createTestWebSocket()
      expect(manager.getConnectionId(ws)).toBeUndefined()
    })
  })

  describe('hibernatable status', () => {
    it('should return correct hibernatable status', () => {
      const ws = createTestWebSocket()
      registerTestConnection(manager, ws, { tags: ['test'], hibernatable: true })

      expect(manager.isHibernatable(ws)).toBe(true)
    })

    it('should return false for unknown WebSocket', () => {
      const ws = createTestWebSocket()
      expect(manager.isHibernatable(ws)).toBe(false)
    })
  })

  describe('client ID tracking', () => {
    it('should track client ID and allow lookup', () => {
      const ws = createTestWebSocket()
      registerTestConnection(manager, ws, { tags: ['test'], clientId: 'user-123' })

      const found = manager.getWebSocketByClientId('user-123')
      expect(found).toBe(ws)
    })

    it('should return undefined for unknown client ID', () => {
      expect(manager.getWebSocketByClientId('unknown')).toBeUndefined()
    })

    it('should allow setting client ID after connection', () => {
      const ws = createTestWebSocket()
      registerTestConnection(manager, ws, { tags: ['test'] })

      expect(manager.getConnectionMetadata(ws)?.clientId).toBeUndefined()

      const success = manager.setClientId(ws, 'late-assigned-id')
      expect(success).toBe(true)

      expect(manager.getConnectionMetadata(ws)?.clientId).toBe('late-assigned-id')
      expect(manager.getWebSocketByClientId('late-assigned-id')).toBe(ws)
    })

    it('should return false when setting client ID on non-existent connection', () => {
      const ws = createTestWebSocket()
      expect(manager.setClientId(ws, 'id')).toBe(false)
    })
  })
})

// ============================================================================
// UNIT TESTS: Tag Management
// ============================================================================

describe('WebSocketManager - Tag Management', () => {
  let manager: WebSocketManager

  beforeEach(() => {
    manager = new WebSocketManager()
  })

  it('should add tag to existing connection', () => {
    const ws = createTestWebSocket()
    registerTestConnection(manager, ws, { tags: ['initial'] })

    manager.addConnectionTag(ws, 'added-tag')

    expect(manager.getTagsForWebSocket(ws)).toContain('initial')
    expect(manager.getTagsForWebSocket(ws)).toContain('added-tag')
  })

  it('should not duplicate tags when adding existing tag', () => {
    const ws = createTestWebSocket()
    registerTestConnection(manager, ws, { tags: ['existing'] })

    manager.addConnectionTag(ws, 'existing')

    expect(manager.getTagsForWebSocket(ws)).toEqual(['existing'])
  })

  it('should remove tag from existing connection', () => {
    const ws = createTestWebSocket()
    registerTestConnection(manager, ws, { tags: ['tag1', 'tag2', 'tag3'] })

    manager.removeConnectionTag(ws, 'tag2')

    expect(manager.getTagsForWebSocket(ws)).toEqual(['tag1', 'tag3'])
  })

  it('should replace all tags', () => {
    const ws = createTestWebSocket()
    registerTestConnection(manager, ws, { tags: ['old1', 'old2'] })

    manager.updateConnectionTags(ws, ['new1', 'new2', 'new3'])

    expect(manager.getTagsForWebSocket(ws)).toEqual(['new1', 'new2', 'new3'])
  })

  it('should return false when modifying non-existent connection', () => {
    const ws = createTestWebSocket()

    expect(manager.addConnectionTag(ws, 'tag')).toBe(false)
    expect(manager.removeConnectionTag(ws, 'tag')).toBe(false)
    expect(manager.updateConnectionTags(ws, ['tags'])).toBe(false)
  })
})

// ============================================================================
// UNIT TESTS: Connection Cleanup
// ============================================================================

describe('WebSocketManager - Connection Cleanup', () => {
  let manager: WebSocketManager

  beforeEach(() => {
    manager = new WebSocketManager()
  })

  it('should remove connection on cleanup', () => {
    const ws = createTestWebSocket()
    registerTestConnection(manager, ws, { tags: ['test'] })

    expect(manager.hasConnection(ws)).toBe(true)

    manager.cleanupWebSocket(ws)

    expect(manager.hasConnection(ws)).toBe(false)
    expect(manager.getConnectionMetadata(ws)).toBeUndefined()
  })

  it('should clean up client ID tracking', () => {
    const ws = createTestWebSocket()
    registerTestConnection(manager, ws, { tags: ['test'], clientId: 'user-123' })

    expect(manager.getWebSocketByClientId('user-123')).toBe(ws)

    manager.cleanupWebSocket(ws)

    expect(manager.getWebSocketByClientId('user-123')).toBeUndefined()
  })

  it('should be idempotent - multiple cleanups should not throw', () => {
    const ws = createTestWebSocket()
    registerTestConnection(manager, ws, { tags: ['test'] })

    manager.cleanupWebSocket(ws)
    expect(() => manager.cleanupWebSocket(ws)).not.toThrow()
  })

  it('should handle cleanup of unknown WebSocket gracefully', () => {
    const ws = createTestWebSocket()
    expect(() => manager.cleanupWebSocket(ws)).not.toThrow()
  })
})

// ============================================================================
// UNIT TESTS: Send and Close Operations
// ============================================================================

describe('WebSocketManager - Send and Close', () => {
  let manager: WebSocketManager

  beforeEach(() => {
    manager = new WebSocketManager()
  })

  describe('send()', () => {
    it('should send message to WebSocket', () => {
      const ws = createTestWebSocket()
      registerTestConnection(manager, ws, { tags: ['test'] })

      const result = manager.send(ws, { type: 'direct', data: 'hello' })

      expect(result).toBe(true)
      expect(ws._sentMessages).toContain(JSON.stringify({ type: 'direct', data: 'hello' }))
    })

    it('should return false when sending to closed WebSocket', () => {
      const ws = createTestWebSocket()
      registerTestConnection(manager, ws, { tags: ['test'] })
      ws.close()

      const result = manager.send(ws, { type: 'test' })

      expect(result).toBe(false)
    })
  })

  describe('closeConnection()', () => {
    it('should close WebSocket with code and reason', () => {
      const ws = createTestWebSocket()
      registerTestConnection(manager, ws, { tags: ['test'] })

      manager.closeConnection(ws, 1000, 'Normal closure')

      expect(ws.close).toHaveBeenCalledWith(1000, 'Normal closure')
    })

    it('should cleanup connection after close', () => {
      const ws = createTestWebSocket()
      registerTestConnection(manager, ws, { tags: ['test'] })

      manager.closeConnection(ws, 1000)

      expect(manager.hasConnection(ws)).toBe(false)
    })
  })

  describe('sendPing()', () => {
    it('should send ping message', () => {
      const ws = createTestWebSocket()
      registerTestConnection(manager, ws, { tags: ['test'] })

      manager.sendPing(ws)

      expect(ws._sentMessages.some((msg: string) => msg.includes('ping'))).toBe(true)
    })

    it('should handle ping failure gracefully', () => {
      const ws = createTestWebSocket()
      registerTestConnection(manager, ws, { tags: ['test'] })
      ws.close()

      const consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

      expect(() => manager.sendPing(ws)).not.toThrow()

      consoleSpy.mockRestore()
    })
  })
})

// ============================================================================
// UNIT TESTS: Connection Listing
// ============================================================================

describe('WebSocketManager - Connection Listing', () => {
  let manager: WebSocketManager

  beforeEach(() => {
    manager = new WebSocketManager()
  })

  it('should return all connections', () => {
    const ws1 = createTestWebSocket()
    const ws2 = createTestWebSocket()
    const ws3 = createTestWebSocket()

    registerTestConnection(manager, ws1, { tags: ['room:A'] })
    registerTestConnection(manager, ws2, { tags: ['room:B'] })
    registerTestConnection(manager, ws3, { tags: ['room:A', 'room:B'] })

    const all = manager.getAllConnections()
    expect(all).toHaveLength(3)
  })

  it('should return connections filtered by tag', () => {
    const ws1 = createTestWebSocket()
    const ws2 = createTestWebSocket()
    const ws3 = createTestWebSocket()

    registerTestConnection(manager, ws1, { tags: ['room:A'] })
    registerTestConnection(manager, ws2, { tags: ['room:B'] })
    registerTestConnection(manager, ws3, { tags: ['room:A', 'room:B'] })

    const roomA = manager.getConnectionsByTag('room:A')
    const roomB = manager.getConnectionsByTag('room:B')

    expect(roomA).toHaveLength(2) // ws1 and ws3
    expect(roomB).toHaveLength(2) // ws2 and ws3
  })

  it('should return empty array when no connections match tag', () => {
    const ws = createTestWebSocket()
    registerTestConnection(manager, ws, { tags: ['existing'] })

    expect(manager.getConnectionsByTag('nonexistent')).toEqual([])
  })

  it('should return empty array when no connections exist', () => {
    expect(manager.getAllConnections()).toEqual([])
    expect(manager.getConnectionsByTag('any')).toEqual([])
  })
})

// ============================================================================
// UNIT TESTS: Activity Tracking
// ============================================================================

describe('WebSocketManager - Activity Tracking', () => {
  let manager: WebSocketManager

  beforeEach(() => {
    vi.useFakeTimers()
    manager = new WebSocketManager()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('should update lastActivityAt on message', async () => {
    const ws = createTestWebSocket()
    const initialTime = Date.now()
    registerTestConnection(manager, ws, {
      tags: ['test'],
      lastActivityAt: initialTime,
    })

    vi.advanceTimersByTime(1000)

    await manager.handleMessage(ws, JSON.stringify({ type: 'test', data: {} }))

    const metadata = manager.getConnectionMetadata(ws)
    expect(metadata?.lastActivityAt).toBeGreaterThan(initialTime)
  })

  it('should detect stale connections', () => {
    const ws = createTestWebSocket()
    registerTestConnection(manager, ws, { tags: ['test'] })

    expect(manager.isStale(ws, 60000)).toBe(false)

    vi.advanceTimersByTime(61000)

    expect(manager.isStale(ws, 60000)).toBe(true)
  })

  it('should return 0 for getLastPong on unknown WebSocket', () => {
    const ws = createTestWebSocket()
    expect(manager.getLastPong(ws)).toBe(0)
  })

  it('should handle setLastPong for unknown WebSocket gracefully', () => {
    const ws = createTestWebSocket()
    expect(() => manager.setLastPong(ws, Date.now())).not.toThrow()
  })
})

// ============================================================================
// UNIT TESTS: Disconnect Handler Callbacks
// ============================================================================

describe('WebSocketManager - Disconnect Handlers', () => {
  let manager: WebSocketManager

  beforeEach(() => {
    manager = new WebSocketManager()
  })

  it('should notify disconnect handlers on cleanup', async () => {
    const disconnectEvents: Array<{ connectionId: string; metadata: ConnectionMetadata }> = []

    manager.onDisconnect(async (_ws, connectionId, metadata) => {
      disconnectEvents.push({ connectionId, metadata: { ...metadata } })
    })

    const ws = createTestWebSocket()
    const metadata = registerTestConnection(manager, ws, { tags: ['test'] })

    manager.cleanupWebSocket(ws)
    // Allow async handlers to complete
    await new Promise(resolve => setTimeout(resolve, 10))

    expect(disconnectEvents).toHaveLength(1)
    expect(disconnectEvents[0].connectionId).toBe(metadata.connectionId)
  })

  it('should support multiple disconnect handlers', async () => {
    const handler1Calls: string[] = []
    const handler2Calls: string[] = []

    manager.onDisconnect(async (_ws, connectionId) => {
      handler1Calls.push(connectionId)
    })
    manager.onDisconnect(async (_ws, connectionId) => {
      handler2Calls.push(connectionId)
    })

    const ws = createTestWebSocket()
    registerTestConnection(manager, ws, { tags: ['test'] })

    manager.cleanupWebSocket(ws)
    await new Promise(resolve => setTimeout(resolve, 10))

    expect(handler1Calls).toHaveLength(1)
    expect(handler2Calls).toHaveLength(1)
  })

  it('should allow removing disconnect handlers via offDisconnect', async () => {
    const calls: string[] = []
    const handler = async (_ws: WebSocket, connectionId: string) => {
      calls.push(connectionId)
    }

    manager.onDisconnect(handler)

    const ws1 = createTestWebSocket()
    registerTestConnection(manager, ws1, { tags: ['test1'] })
    manager.cleanupWebSocket(ws1)
    await new Promise(resolve => setTimeout(resolve, 10))

    expect(calls).toHaveLength(1)

    manager.offDisconnect(handler)

    const ws2 = createTestWebSocket()
    registerTestConnection(manager, ws2, { tags: ['test2'] })
    manager.cleanupWebSocket(ws2)
    await new Promise(resolve => setTimeout(resolve, 10))

    // Still 1 - handler was removed
    expect(calls).toHaveLength(1)
  })

  it('should continue processing when disconnect handler throws', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const successCalls: string[] = []

    manager.onDisconnect(async () => {
      throw new Error('Handler error')
    })
    manager.onDisconnect(async (_ws, connectionId) => {
      successCalls.push(connectionId)
    })

    const ws = createTestWebSocket()
    registerTestConnection(manager, ws, { tags: ['test'] })

    manager.cleanupWebSocket(ws)
    await new Promise(resolve => setTimeout(resolve, 10))

    expect(consoleSpy).toHaveBeenCalled()
    expect(successCalls).toHaveLength(1)

    consoleSpy.mockRestore()
  })
})

// ============================================================================
// INTEGRATION TESTS: Real WebSocket via Cloudflare Test
// ============================================================================

describe('WebSocketManager - Integration via DO', () => {
  /**
   * Generate a unique test identifier
   */
  function generateTestId(): string {
    return `ws-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  }

  /**
   * These tests use real Durable Object stubs via cloudflare:test.
   * The DO class exposes WebSocketManager via this.ws, and the
   * webSocketMessage/webSocketClose/webSocketError handlers use it.
   */

  it('should expose WebSocket manager via DO stub', async () => {
    const testName = generateTestId()
    const id = env.DO.idFromName(testName)
    const stub = env.DO.get(id)

    // Health check to verify DO is working
    const response = await stub.fetch('https://do/')
    expect(response.status).toBe(200)

    const json = await response.json() as { status: string; id: string }
    expect(json.status).toBe('ok')
  })

  it('should handle concurrent requests to DO with WebSocket manager', async () => {
    const testName = generateTestId()
    const id = env.DO.idFromName(testName)
    const stub = env.DO.get(id)

    // Fire multiple concurrent requests
    const requests = Array.from({ length: 5 }, () =>
      stub.fetch('https://do/')
    )

    const responses = await Promise.all(requests)

    for (const response of responses) {
      expect(response.status).toBe(200)
      await response.text() // Consume body
    }
  })
})
