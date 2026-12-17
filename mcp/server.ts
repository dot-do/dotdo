// MCP Server - Model Context Protocol implementation
import { Hono } from 'hono'
import { ToolRegistry } from './discovery.js'
import { getErrorMessage } from '@dotdo/db/errors'

export interface MCPServerOptions {
  name?: string
  version?: string
  registry?: ToolRegistry
}

export interface MCPTool {
  name: string
  description: string
  inputSchema: object
  execute: (params: unknown) => Promise<unknown>
}

export interface MCPServer {
  readonly tools: readonly MCPTool[]
  registry?: ToolRegistry | undefined
  addTool(tool: MCPTool): void
  fetch: (request: Request, env?: unknown, ctx?: ExecutionContext) => Response | Promise<Response>
}

export function createMCPServer(options: MCPServerOptions = {}): MCPServer {
  const { name = 'dotdo-mcp', version = '0.0.1', registry = new ToolRegistry() } = options
  const app = new Hono()

  // MCP Protocol endpoints

  // Initialize - return server info
  app.post('/mcp/initialize', async (c) => {
    return c.json({
      protocolVersion: '2024-11-05',
      capabilities: {
        tools: {}
      },
      serverInfo: {
        name,
        version
      }
    })
  })

  // List tools
  app.get('/mcp/tools', async (c) => {
    return c.json({ tools: registry.listMetadata() })
  })

  // Call tool
  app.post('/mcp/tools/call', async (c) => {
    const { name: toolName, arguments: args } = await c.req.json<{
      name: string
      arguments?: unknown
    }>()

    const tool = registry.get(toolName)
    if (!tool) {
      return c.json({
        isError: true,
        content: [{ type: 'text', text: `Tool not found: ${toolName}` }]
      }, 404)
    }

    try {
      const result = await tool.execute(args)
      return c.json({
        content: [{ type: 'text', text: JSON.stringify(result) ?? 'null' }]
      })
    } catch (error) {
      return c.json({
        isError: true,
        content: [{ type: 'text', text: getErrorMessage(error) }]
      }, 500)
    }
  })

  // Health check
  app.get('/', (c) => c.json({ name, version, tools: registry.list().length }))

  return {
    get tools() {
      return Object.freeze(registry.list())
    },
    registry,
    addTool(tool: MCPTool) {
      registry.register(tool)
    },
    fetch: app.fetch.bind(app)
  }
}
