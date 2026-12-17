/**
 * Node-based Vitest config for testing pure TypeScript modules
 * that don't require the Workers runtime.
 *
 * Usage:
 *   npx vitest run --config api/vitest.node.config.ts
 */
import { defineConfig } from 'vitest/config'
import { workspaceAliases } from '../vitest.aliases'

export default defineConfig({
  resolve: { alias: workspaceAliases },
  test: {
    // Include pure TypeScript tests that don't require Workers runtime or DO bindings
    // Tests requiring cloudflare:test, env.DO bindings, or deep package dependencies
    // must use the workers config (vitest.config.ts)
    include: [
      // HATEOAS tests - standalone, no deep dependencies
      'tests/hateoas.test.ts',
      'tests/hateoas-e2e.test.ts',
      // OpenAPI tests - mostly standalone
      'tests/openapi.test.ts',
      'tests/openapi-validation.test.ts',
      'tests/openapi-yaml-escaping.test.ts',
      'tests/openapi-zod-validation.test.ts',
      // Resource tests - standalone
      'tests/resource.test.ts',
      // Codegen tests - standalone
      'tests/sdk-gen.test.ts',
      'tests/cli-gen.test.ts',
      'tests/mcp-gen.test.ts',
      // SDK tests - standalone
      'tests/sdk.test.ts',
      'tests/sdk-openapi.test.ts',
    ],
    globals: true,
    testTimeout: 15000,
  },
})
