// Workers and Node projects own their runtime settings. The v4 packages use pnpm test:v4.
import { defineConfig } from 'vitest/config'
import { workspaceAliases } from './vitest.aliases'

export default defineConfig({
  test: {
    projects: [
      // Durable Object packages with custom bindings
      './do/vitest.config.ts',
      './db/vitest.config.ts',
      './api/vitest.config.ts',
      './mcp/vitest.config.ts',
      './do/business/vitest.config.ts',
      // RPC packages
      './rpc/vitest.config.ts',
      './dotdo/vitest.config.ts',
      './sdks/rpc.do/vitest.config.ts',
      './sdks/sdk.do/vitest.config.ts',
      './sdks/platform.do/vitest.config.ts',
      // Auth packages
      './auth/vitest.config.ts',
      './auth/oauth/vitest.config.ts',
      // AI package
      './ai/vitest.config.ts',
      // Utils package
      './utils/vitest.config.ts',
      // Integrations package
      './integrations/vitest.config.ts',
      // Core types package
      './core/vitest.config.ts',
      './observability/vitest.config.ts',
      './app/vitest.node.config.ts',
      { test: { name: 'db-cli', include: ['db/tests/cli.test.ts'] } },
      { resolve: { alias: workspaceAliases }, test: { name: 'mcp-cli', include: ['mcp/tests/cli.test.ts'] } },
    ],

    // CRITICAL: Limit concurrency to prevent resource exhaustion
    // Workers pool with miniflare is memory-intensive
    maxConcurrency: 1,
    maxWorkers: 1,
    minWorkers: 1,
    fileParallelism: false,

    // Coverage configuration
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html', 'lcov'],
      include: [
        'auth/**/*.ts',
        'auth/oauth/**/*.ts',
        'ai/**/*.ts',
        'rpc/**/*.ts',
        'sdks/rpc.do/**/*.ts',
        'db/**/*.ts',
        'do/**/*.ts',
        'api/**/*.ts',
        'mcp/**/*.ts',
        'do/business/**/*.ts',
        'dotdo/**/*.ts',
        'app/**/*.ts',
        'observability/**/*.ts',
      ],
      exclude: [
        '**/*.test.ts',
        '**/__tests__/**',
        '**/node_modules/**',
        '**/.worktrees/**',
        '**/primitives/**',
        '**/dist/**',
        '**/build/**',
        '**/vitest.config.ts',
        '**/wrangler.jsonc',
      ],
      thresholds: {
        statements: 65,
        branches: 60,
        functions: 60,
        lines: 65,
      },
    },
  },
})
