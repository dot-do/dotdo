#!/usr/bin/env node
/**
 * @dotdo/mcp CLI - Standalone MCP Server
 *
 * Run as a standalone MCP server using stdio transport.
 * This allows AI agents like Claude Code to connect directly.
 *
 * Usage:
 *   npx @dotdo/mcp              # Start stdio server
 *   npx @dotdo/mcp --help       # Show help
 *   npx @dotdo/mcp --version    # Show version
 *   npx @dotdo/mcp --http       # Start HTTP server (default port 3000)
 *   npx @dotdo/mcp --http --port 8080  # HTTP server on custom port
 *
 * MCP stdio integration (claude_desktop_config.json):
 *   {
 *     "mcpServers": {
 *       "dotdo": {
 *         "command": "npx",
 *         "args": ["@dotdo/mcp"]
 *       }
 *     }
 *   }
 *
 * @module @dotdo/mcp/cli
 */

import { createMCPServer, type MCPServer } from './server.js'
import { realpathSync } from 'node:fs'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { createScopedLogger, LogLevel } from '@dotdo/utils/logger'

const logger = createScopedLogger({ level: LogLevel.INFO, prefix: '[mcp]' })

/**
 * CLI options parsed from arguments
 */
interface CLIOptions {
  help: boolean
  version: boolean
  http: boolean
  port: number
  verbose: boolean
}

/**
 * Parse CLI arguments
 */
function parseArgs(args: string[]): CLIOptions {
  const options: CLIOptions = {
    help: false,
    version: false,
    http: false,
    port: 3000,
    verbose: false,
  }

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    switch (arg) {
      case '-h':
      case '--help':
        options.help = true
        break
      case '-v':
      case '--version':
        options.version = true
        break
      case '--http':
        options.http = true
        break
      case '-p':
      case '--port':
        options.port = parseInt(args[++i] || '3000', 10)
        break
      case '--verbose':
        options.verbose = true
        break
    }
  }

  return options
}

/**
 * Show help message
 */
function showHelp(): void {
  console.log(`
dotdo-mcp - Standalone MCP Server for dotdo

USAGE:
  npx @dotdo/mcp [OPTIONS]

OPTIONS:
  -h, --help       Show this help message
  -v, --version    Show version
  --http           Run as HTTP server instead of stdio
  -p, --port NUM   HTTP server port (default: 3000)
  --verbose        Enable verbose logging

TOOLS:
  - do             Execute code in DO sandbox

MCP INTEGRATION:
  Add to claude_desktop_config.json:
  {
    "mcpServers": {
      "dotdo": {
        "command": "npx",
        "args": ["@dotdo/mcp"]
      }
    }
  }

For more information, visit https://dotdo.dev
`)
}

/**
 * Show version
 */
function showVersion(): void {
  console.log('0.0.1')
}

// Route stdio JSON-RPC through the same in-process handlers as HTTP.
async function handleLine(server: MCPServer, line: string, verbose: boolean) {
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }
  }
  const { method, params, id } = message ?? {}
  const reply = { jsonrpc: '2.0', id: id ?? null }
  if (message?.jsonrpc !== '2.0' || typeof method !== 'string') {
    return { ...reply, error: { code: -32600, message: 'Invalid request' } }
  }
  if (id === undefined) return // Notifications have no replies.
  if (verbose) console.error('[mcp] Request', method)

  if (method !== 'initialize' && method !== 'tools/list' && method !== 'tools/call') {
    return { ...reply, error: { code: -32601, message: 'Method not found: ' + method } }
  }
  if (method === 'tools/call' && typeof params?.name !== 'string') {
    return { ...reply, error: { code: -32602, message: 'Tool name is required' } }
  }
  const list = method === 'tools/list'
  try {
    const response = await server.fetch(new Request('http://local/mcp/' + (list ? 'tools' : method), {
      method: list ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: list ? undefined : JSON.stringify(params ?? {}),
    }))
    if (response.status === 404) {
      return { ...reply, error: { code: -32601, message: 'Tool not found: ' + params.name } }
    }
    return { ...reply, result: await response.json() }
  } catch (error) {
    return { ...reply, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } }
  }
}

export async function runStdioServer(
  server: MCPServer,
  verbose: boolean,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout
): Promise<void> {
  const lines = createInterface({ input, terminal: false })
  for await (const line of lines) {
    if (!line.trim()) continue
    const response = await handleLine(server, line, verbose)
    if (response && !output.write(JSON.stringify(response) + '\n')) await once(output, 'drain')
  }
}

/**
 * Run HTTP server
 */
async function runHttpServer(server: MCPServer, port: number, verbose: boolean): Promise<void> {
  if (verbose) {
    logger.info(`Starting HTTP server on port ${port}`)
    logger.info('Tools:', server.tools.map((t) => t.name))
  }

  // Use Node's built-in http server
  const { createServer } = await import('http')

  const httpServer = createServer(async (req, res) => {
    // Convert Node request to Web Request
    const url = new URL(req.url || '/', `http://localhost:${port}`)
    const body = await new Promise<string>((resolve) => {
      let data = ''
      req.on('data', (chunk) => (data += chunk))
      req.on('end', () => resolve(data))
    })

    const requestInit: RequestInit = {
      method: req.method || 'GET',
      headers: Object.fromEntries(
        Object.entries(req.headers).filter(([_, v]) => v !== undefined) as [string, string][]
      ),
    }
    if (body) {
      requestInit.body = body
    }
    const request = new Request(url.toString(), requestInit)

    // Handle request through MCP server
    const response = await server.fetch(request)

    // Write response
    res.writeHead(response.status, Object.fromEntries(response.headers.entries()))
    res.end(await response.text())
  })

  httpServer.listen(port, 'localhost', () => {
    logger.info(`dotdo-mcp HTTP server running on http://localhost:${port}`)
    logger.info('Endpoints:')
    logger.info(`  POST /mcp/initialize   - Initialize server`)
    logger.info(`  GET  /mcp/tools        - List available tools`)
    logger.info(`  POST /mcp/tools/call   - Call a tool`)
    logger.info(`  GET  /                 - Health check`)
  })
}

/**
 * Main entry point
 */
export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const options = parseArgs(argv)

  if (options.help) {
    showHelp()
    return
  }

  if (options.version) {
    showVersion()
    return
  }

  const { doTool } = await import('./do.js')
  const server = createMCPServer()
  // Standalone mode has no backing stores for the search and fetch factories.
  server.addTool(doTool)
  if (options.http) {
    await runHttpServer(server, options.port, options.verbose)
  } else {
    await runStdioServer(server, options.verbose)
  }
}

// npm invokes the CLI through a bin symlink.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    logger.error('Error:', error)
    process.exit(1)
  })
}
