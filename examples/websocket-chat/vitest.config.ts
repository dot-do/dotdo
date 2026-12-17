/**
 * Vitest Configuration for WebSocket Chat Example Tests
 *
 * Uses @cloudflare/vitest-pool-workers to run tests with real Durable Objects.
 * NO MOCKS - uses real miniflare instances per CLAUDE.md guidelines.
 */

import { defineWorkersConfig } from '@cloudflare/vitest-pool-workers/config'
import { workspaceAliases } from '../../vitest.aliases'

export default defineWorkersConfig({
  resolve: {
    alias: workspaceAliases,
  },
  test: {
    include: ['tests/**/*.test.ts'],
    exclude: ['**/node_modules/**'],

    // Limit concurrency - workers pool is memory-intensive
    maxConcurrency: 1,
    maxWorkers: 1,
    minWorkers: 1,
    fileParallelism: false,

    poolOptions: {
      workers: {
        wrangler: {
          configPath: './wrangler.jsonc',
        },
        singleWorker: true,
        isolatedStorage: false,
        miniflare: {
          durableObjectsPersist: false,
          bindings: {
            TEST_MODE: 'true',
          },
        },
      },
    },

    testTimeout: 30000,
    hookTimeout: 30000,
  },
})
