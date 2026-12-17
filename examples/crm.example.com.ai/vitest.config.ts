/**
 * Vitest Configuration for CRM Tenant DO Tests
 *
 * This configuration uses @cloudflare/vitest-pool-workers to run tests
 * inside the Cloudflare Workers runtime with real Durable Objects.
 *
 * These tests define the expected behavior for hierarchical tenant DOs
 * in the crm.example.com.ai domain. Tests are expected to FAIL until
 * the $Context function and tenant DO architecture are implemented.
 *
 * Usage:
 *   npx vitest run --config examples/crm.example.com.ai/vitest.config.ts
 *
 * @module examples/crm.example.com.ai/vitest.config
 */

import { defineWorkersConfig } from '@cloudflare/vitest-pool-workers/config'
import { resolve } from 'node:path'
import { workspaceAliases } from '../../vitest.aliases'

export default defineWorkersConfig({
  resolve: {
    alias: workspaceAliases,
  },
  // Set root to this example directory
  root: __dirname,
  test: {
    name: 'crm-tenant-do',
    globals: true,

    // Only include tests from this example directory
    include: ['./tests/**/*.test.ts'],

    exclude: ['**/node_modules/**'],

    // CRITICAL: Limit concurrency to prevent resource exhaustion
    maxConcurrency: 1,
    maxWorkers: 1,
    minWorkers: 1,
    fileParallelism: false,

    poolOptions: {
      workers: {
        // Use root wrangler config for DO bindings
        wrangler: {
          configPath: resolve(__dirname, '../../wrangler.jsonc'),
        },
        singleWorker: true,
        isolatedStorage: false,
        miniflare: {
          durableObjectsPersist: false,
          unsafeEvalBinding: 'UNSAFE_EVAL',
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
