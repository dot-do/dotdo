import { describe, it, expect, afterEach, vi } from 'vitest'
import { main, runStdioServer } from '../cli'
import { createMCPServer } from '../server'
import { PassThrough, Readable } from 'node:stream'
import { resolve } from 'path'
import { existsSync, readFileSync } from 'fs'

describe('MCP CLI', () => {
  const cliPath = resolve(__dirname, '../cli.ts')
  const packageJsonPath = resolve(__dirname, '../package.json')

  describe('bin entry', () => {
    it('should have bin entry in package.json', () => {
      const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf-8'))
      expect(packageJson.bin).toBeDefined()
      expect(packageJson.bin['dotdo-mcp']).toBe('./dist/cli.js')
    })

    it('should have cli.ts file', () => {
      expect(existsSync(cliPath)).toBe(true)
    })
  })

  describe('cli execution', () => {
    it('exports main for programmatic invocation', () => {
      expect(typeof main).toBe('function')
    })

    it('should have proper shebang', () => {
      const content = readFileSync(cliPath, 'utf-8')
      expect(content.startsWith('#!/usr/bin/env node')).toBe(true)
    })
  })

  afterEach(() => { vi.restoreAllMocks() })

  it('lists only the tools available in standalone mode', async () => {
    const output = vi.spyOn(console, 'log').mockImplementation(() => {})
    await main(['--help'])
    const help = output.mock.calls.flat().join('\n')
    expect(help).toContain('dotdo-mcp')
    expect(help).toMatch(/- do\s/)
    expect(help).not.toMatch(/- (search|fetch)\s/)
  })

  it('shows the CLI version without starting a server', async () => {
    const output = vi.spyOn(console, 'log').mockImplementation(() => {})
    await main(['--version'])
    expect(output).toHaveBeenCalledWith(JSON.parse(readFileSync(packageJsonPath, 'utf8')).version)
  })
})

describe('MCP stdio', () => {
  const server = createMCPServer({ name: 'test', version: '1.2.3' })
  server.addTool({
    name: 'echo', description: 'Echo a value', inputSchema: {},
    async execute(value) {
      await new Promise(resolve => setTimeout(resolve, 1))
      return value
    },
  })

  async function exchange(...messages: unknown[]) {
    const input = Readable.from(messages.map(m => (typeof m === 'string' ? m : JSON.stringify(m)) + '\n'))
    const output = new PassThrough()
    let stdout = ''
    output.setEncoding('utf8').on('data', chunk => { stdout += chunk })
    await runStdioServer(server, false, input, output)
    return stdout.trim().split('\n').map(line => JSON.parse(line))
  }

  it('uses the configured server and drains pending calls when stdin closes', async () => {
    const params = { name: 'echo', arguments: { count: 2 } }
    const [init, list, call] = await exchange(
      { jsonrpc: '2.0', id: 0, method: 'initialize' },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 'list', method: 'tools/list' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params },
    )
    expect(init.id).toBe(0)
    expect(init.result.serverInfo).toEqual({ name: 'test', version: '1.2.3' })
    expect(list).toMatchObject({ id: 'list', result: { tools: [{ name: 'echo' }] } })
    const http = await server.fetch(new Request('http://local/mcp/tools/call', {
      method: 'POST', body: JSON.stringify(params),
    }))
    expect(call).toEqual({ jsonrpc: '2.0', id: 2, result: await http.json() })
    expect(call.result.content).toEqual([{ type: 'text', text: '{"count":2}' }])
  })

  it('preserves request IDs, skips notifications and continues after malformed input', async () => {
    const replies = await exchange(
      '{',
      { jsonrpc: '2.0', method: 'notifications/unknown' },
      { jsonrpc: '2.0', id: 'a', method: 'unknown' },
      { jsonrpc: '2.0', id: 'b', method: 'tools/call', params: { name: 'missing' } },
    )
    expect(replies).toMatchObject([
      { id: null, error: { code: -32700 } },
      { id: 'a', error: { code: -32601 } },
      { id: 'b', error: { code: -32601 } },
    ])
  })
})
