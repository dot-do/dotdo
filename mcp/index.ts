/**
 * @dotdo/mcp - Model Context Protocol Server
 *
 * Provides an MCP (Model Context Protocol) server implementation with built-in tools
 * for AI agents. Required by ChatGPT and DeepResearch for search and fetch capabilities.
 *
 * ## Key Features
 *
 * - **MCP Server**: Standards-compliant MCP server with tool registration
 * - **Search Tool**: Web search capabilities for AI agents
 * - **Fetch Tool**: URL fetching with content extraction
 * - **DO Tool**: Basic Durable Object sandbox for code execution
 * - **Sandbox Tool**: Full WorkflowContext ($) sandbox with rate limiting
 * - **Tool Discovery**: Registry for organizing and discovering available tools
 * - **Resource Limits**: Configurable memory, CPU, and rate limits
 *
 * @example
 * ```typescript
 * import { createMCPServer, searchTool, fetchTool, createSandbox } from '@dotdo/mcp'
 *
 * // Create an MCP server
 * const server = createMCPServer({
 *   name: 'my-mcp-server',
 *   version: '1.0.0'
 * })
 *
 * // Add built-in tools
 * server.addTool(searchTool)
 * server.addTool(fetchTool)
 *
 * // Create a sandboxed execution environment
 * const sandbox = createSandbox({
 *   permissions: { network: true, filesystem: false },
 *   resourceLimits: { maxMemoryMB: 128, maxExecutionMs: 5000 }
 * })
 *
 * // Execute code in sandbox
 * const result = await sandbox.execute('return 2 + 2')
 * ```
 *
 * @module @dotdo/mcp
 */

// Server exports
export { createMCPServer } from './server'
export type { MCPServerOptions, MCPServer, MCPTool } from './server'

// Tool exports
export { searchTool, createSearchTool } from './search'
export { fetchTool, createFetchTool } from './fetch'
export { doTool } from './do'
export { createSandboxTool, sandboxToolMetadata } from './tools/sandbox'

// Sandbox exports
export {
  createSandbox,
  DEFAULT_RESOURCE_LIMITS,
  DEFAULT_RATE_LIMIT,
  DEFAULT_CONCURRENCY_LIMIT,
  RateLimiter,
  ConcurrencyLimiter,
  SandboxResourceEnforcer,
  createScopedResourceEnforcer
} from './sandbox'

export type {
  Sandbox,
  SandboxOptions,
  SandboxResult,
  SandboxPermissions,
  AuditLog,
  ResourceLimits,
  ResourceUsage,
  RateLimitConfig,
  ConcurrencyLimitConfig
} from './sandbox'

// Discovery exports
export { ToolRegistry, ToolCategory } from './discovery'
export type { ToolMetadata } from './discovery'

// Type exports (local definitions to avoid @dotdo/do dependency)
export type { WorkflowContext, DoOptions } from './types'
