/**
 * Vitest Workspace Configuration
 *
 * Organizes tests into separate workspaces by environment and purpose:
 *
 * Node Environment:
 * - node: File system / config verification tests
 * - schema: Database schema tests
 * - iceberg: Direct table navigation tests
 * - objects: Durable Objects tests (mocked runtime)
 * - lib: Library utility tests
 * - snippets: Event normalizer tests
 * - workflows: Workflow proxy tests
 * - types: Type definition tests
 * - evals: Evaluation storage tests
 * - app: TanStack Start / Fumadocs build tests
 * - utils: Utility tests (hash, etc.)
 * - mocks: Test mocks infrastructure
 * - flags: Feature flags tests
 * - rate-limit: Rate limit binding tests
 *
 * Workers Environment:
 * - workers: Runtime integration tests (uses @cloudflare/vitest-pool-workers)
 * - duckdb-wasm: DuckDB WASM instantiation tests (requires Workers runtime)
 *
 * Run specific workspace: npx vitest --project=workers
 * Run all workspaces: npx vitest --workspace
 *
 * @see tests/config/vitest.shared.ts for shared configuration
 * @see tests/config/vitest.workers.config.ts for Workers pool configuration
 */

import { defineWorkspace } from 'vitest/config'
import { resolve } from 'path'
import {
  sharedTestConfig,
  nodeResolveConfig,
  defaultExcludes,
  CHDB_MOCK,
  PROJECT_ROOT,
  GLOBAL_SETUP,
} from './tests/config/vitest.shared'

/**
 * Creates a Node.js test workspace configuration
 * Reduces boilerplate for node-based test workspaces
 */
function createNodeWorkspace(
  name: string,
  include: string[],
  options: { setupFiles?: string[] } = {}
) {
  // Always include global setup, then any custom setup files
  const setupFiles = [GLOBAL_SETUP, ...(options.setupFiles ?? [])]

  return {
    test: {
      ...sharedTestConfig,
      name,
      include,
      exclude: defaultExcludes,
      environment: 'node' as const,
      setupFiles,
    },
    resolve: nodeResolveConfig,
  }
}

export default defineWorkspace([
  // ============================================
  // Node Environment Tests
  // ============================================

  // File system / config verification tests
  createNodeWorkspace('node', [
    'api/tests/setup.test.ts',
    'api/tests/static-assets.test.ts',
    'api/tests/entry-points.test.ts',
  ]),

  // Database schema tests
  createNodeWorkspace('schema', ['db/tests/**/*.test.ts', 'db/schema/tests/**/*.test.ts']),

  // Iceberg table navigation tests
  createNodeWorkspace('iceberg', ['db/iceberg/**/*.test.ts']),

  // EdgeVec vector index persistence tests
  createNodeWorkspace('edgevec', ['db/edgevec/**/*.test.ts']),

  // Graph Query Engine tests (BFS/DFS, path finding, pattern matching)
  createNodeWorkspace('graph', ['db/graph/**/*.test.ts']),

  // Analytics engine tests (ClickHouse-grade columnar storage)
  createNodeWorkspace('analytics', ['db/analytics/**/*.test.ts']),

  // Distributed DuckDB Analytics Engine tests (query routing, distributed joins, parallel aggregation)
  createNodeWorkspace('duckdb-analytics-engine', ['db/duckdb-distributed/**/*.test.ts']),

  // Parquet writer/reader tests
  createNodeWorkspace('parquet', ['db/parquet/**/*.test.ts']),

  // DB primitives tests (column stores, compression codecs)
  createNodeWorkspace('db-primitives', ['db/primitives/**/*.test.ts']),

  // EdgePostgres tests (PGLite + FSX integration)
  createNodeWorkspace('edge-postgres', ['db/edge-postgres/**/*.test.ts']),

  // Durable Objects tests (mocked runtime)
  createNodeWorkspace('objects', ['objects/tests/**/*.test.ts']),

  // Persistence layer tests (checkpoint, WAL, tiered storage, replication, migration)
  createNodeWorkspace('persistence', ['objects/persistence/tests/**/*.test.ts']),

  // Library utility tests (sqids, mixins, executors, rpc, sql, logging, channels, humans, colo, etc.)
  createNodeWorkspace('lib', ['lib/tests/**/*.test.ts', 'lib/mixins/tests/**/*.test.ts', 'lib/executors/tests/**/*.test.ts', 'lib/rpc/tests/**/*.test.ts', 'lib/sql/tests/**/*.test.ts', 'lib/logging/tests/**/*.test.ts', 'lib/channels/tests/**/*.test.ts', 'lib/humans/tests/**/*.test.ts', 'lib/colo/tests/**/*.test.ts']),

  // Cloudflare integration tests (Workflows, etc.)
  createNodeWorkspace('cloudflare', ['lib/cloudflare/tests/**/*.test.ts']),

  // Event normalizer tests (excludes e2e tests which have separate workspace)
  createNodeWorkspace('snippets', ['snippets/tests/**/*.test.ts'], {
    // Exclude e2e tests - they have their own workspace with different config
  }),

  // Snippets E2E tests (require E2E_ENABLED=true)
  {
    test: {
      ...sharedTestConfig,
      name: 'snippets-e2e',
      include: ['snippets/tests/e2e/**/*.test.ts'],
      exclude: defaultExcludes,
      environment: 'node' as const,
      setupFiles: [GLOBAL_SETUP],
      // E2E tests need longer timeouts for pipeline flush
      testTimeout: 180_000, // 3 minutes
      hookTimeout: 60_000,  // 1 minute
    },
    resolve: nodeResolveConfig,
  },

  // Workflow proxy tests ($ proxy, domain, hash, flag)
  createNodeWorkspace('workflows', ['workflows/**/*.test.ts']),

  // Type definition tests
  createNodeWorkspace('types', ['types/tests/**/*.test.ts']),

  // Evaluation storage tests
  createNodeWorkspace('evals', ['evals/tests/**/*.test.ts']),

  // DB Proxy tests (fluent query builder)
  createNodeWorkspace('db-proxy', ['db/proxy/tests/**/*.test.ts']),

  // Payload plugin tests
  createNodeWorkspace('payload', ['db/payload/tests/**/*.test.ts']),

  // TanStack Start / Fumadocs build tests
  createNodeWorkspace('app', ['app/tests/**/*.test.ts']),

  // App hooks tests (file structure verification for TDD)
  createNodeWorkspace('app-hooks', ['app/lib/hooks/**/*.test.ts']),

  // App React component tests (jsdom environment for React testing)
  {
    test: {
      ...sharedTestConfig,
      name: 'app-components',
      include: ['app/tests/**/*.test.tsx', 'app/__tests__/**/*.test.tsx', 'app/components/**/__tests__/**/*.test.tsx'],
      exclude: defaultExcludes,
      environment: 'jsdom' as const,
      setupFiles: ['./app/tests/setup.ts'],
    },
    resolve: {
      alias: {
        ...(nodeResolveConfig?.alias || {}),
        '@dotdo/client': resolve(PROJECT_ROOT, 'packages/client/src/index.ts'),
        '@dotdo/react': resolve(PROJECT_ROOT, 'packages/react/src/index.ts'),
      },
    },
  },

  // Client React hook tests (jsdom environment for React testing)
  {
    test: {
      ...sharedTestConfig,
      name: 'client-hooks',
      include: ['client/tests/**/*.test.tsx', 'client/tests/**/*.test.ts'],
      exclude: defaultExcludes,
      environment: 'jsdom' as const,
      setupFiles: ['./app/tests/setup.ts'],
    },
    resolve: nodeResolveConfig,
  },

  // Utility tests (hash, etc.)
  createNodeWorkspace('utils', ['tests/utils/**/*.test.ts']),

  // API root discovery tests (Node environment, tests endpoint structure)
  {
    test: {
      ...sharedTestConfig,
      name: 'api-discovery',
      include: ['tests/api/**/*.test.ts'],
      exclude: defaultExcludes,
      environment: 'node' as const,
      setupFiles: ['./tests/api/setup.ts'],
    },
    resolve: nodeResolveConfig,
  },

  // Test harness utilities tests
  createNodeWorkspace('harness', ['tests/harness/**/*.test.ts']),

  // ACID test suite (Phase 1-6 tests for consistency/durability)
  createNodeWorkspace('acid', ['tests/acid/**/*.test.ts']),

  // Test mocks infrastructure
  createNodeWorkspace('mocks', ['tests/mocks/**/*.test.ts']),

  // Feature flags tests
  createNodeWorkspace('flags', ['tests/flags/**/*.test.ts']),

  // Rate limit binding tests
  createNodeWorkspace('rate-limit', ['tests/rate-limit/**/*.test.ts']),

  // Database migrations tests
  createNodeWorkspace('migrations', ['tests/migrations/**/*.test.ts']),

  // Vault credential storage tests
  createNodeWorkspace('vault', ['tests/vault/**/*.test.ts']),

  // Session replay tests
  createNodeWorkspace('session-replay', ['tests/session-replay/**/*.test.ts']),

  // Usage/analytics tests
  createNodeWorkspace('usage', ['tests/usage/**/*.test.ts']),

  // Cache tests (visibility cache, etc.)
  createNodeWorkspace('cache', ['tests/cache/**/*.test.ts']),

  // Visibility tests (with chdb mock)
  {
    test: {
      ...sharedTestConfig,
      name: 'visibility',
      include: ['tests/visibility/**/*.test.ts'],
      exclude: defaultExcludes,
      environment: 'node' as const,
    },
    resolve: {
      alias: {
        ...(nodeResolveConfig?.alias || {}),
        chdb: CHDB_MOCK,
      },
    },
  },

  // Tests for types in tests/types directory
  createNodeWorkspace('tests-types', ['tests/types/**/*.test.ts']),

  // Streams transformation tests (Pipeline SQL transforms)
  createNodeWorkspace('streams', ['tests/streams/**/*.test.ts']),

  // Tail worker and other worker processing tests (non-runtime)
  createNodeWorkspace('tests-workers', ['tests/workers/**/*.test.ts']),

  // Observability tail worker tests (pipeline integration)
  createNodeWorkspace('observability-tail', ['workers/observability-tail/tests/**/*.test.ts']),

  // Tests for objects in tests/objects directory (mocked Durable Objects)
  createNodeWorkspace('tests-objects', ['tests/objects/**/*.test.ts']),

  // Transport layer tests (auth-layer JWT, RPC, etc.)
  createNodeWorkspace('transport', ['tests/transport/**/*.test.ts']),

  // CLI tests (device auth, config management)
  createNodeWorkspace('cli', ['cli/tests/**/*.test.ts']),

  // API generators tests (MCP tools, etc.)
  createNodeWorkspace('generators', ['api/generators/tests/**/*.test.ts']),

  // API routes tests (Node environment, for isolated route testing)
  createNodeWorkspace('api-routes', ['api/routes/tests/**/*.test.ts']),

  // Compat layer tests (API-compatible SDKs backed by DO)
  createNodeWorkspace('compat', ['compat/**/*.test.ts', 'db/compat/**/*.test.ts', 'search/compat/**/*.test.ts', 'config/compat/**/*.test.ts', 'storage/compat/**/*.test.ts']),

  // Channel primitive tests (unified pub/sub)
  createNodeWorkspace('channel', ['primitives/channel/**/*.test.ts']),

  // TriggerEngine primitive tests (universal triggers)
  createNodeWorkspace('trigger-engine', ['primitives/trigger-engine/**/*.test.ts']),

  // MigrationEngine primitive tests (database migrations)
  createNodeWorkspace('migration-engine', ['primitives/migration-engine/**/*.test.ts']),

  // Database core tests (sharding, replication, tiering, vectors)
  createNodeWorkspace('db-core', ['db/core/**/*.test.ts']),

  // TanStack DB sync engine tests
  createNodeWorkspace('tanstack', ['db/tanstack/**/*.test.ts']),

  // @dotdo/turso package tests
  createNodeWorkspace('turso', ['packages/turso/tests/**/*.test.ts']),

  // @dotdo/duckdb-worker package tests (Node.js compatible tests only)
  // Note: Workers-specific tests are in packages/duckdb-worker/tests/workers/ and run in duckdb-worker-workers project
  createNodeWorkspace('duckdb-worker', [
    'packages/duckdb-worker/tests/*.test.ts',  // Root test files only, not workers/
    'packages/duckdb-worker/tests/benchmarks/**/*.test.ts',  // Benchmarks (R2 colocation, etc.)
  ]),

  // @dotdo/duckdb-worker E2E tests (live worker HTTP tests)
  createNodeWorkspace('duckdb-worker-e2e', [
    'packages/duckdb-worker/tests/e2e/**/*.test.ts',
  ]),

  // @dotdo/duckdb-worker distributed query layer tests
  createNodeWorkspace('duckdb-distributed', [
    'packages/duckdb-worker/src/distributed/tests/**/*.test.ts',
  ]),

  // @dotdo/worker-helpers package tests (Customer Worker Helpers)
  createNodeWorkspace('worker-helpers', ['packages/worker-helpers/tests/**/*.test.ts']),

  // @dotdo/client package tests (RPC Client SDK)
  createNodeWorkspace('client', ['packages/client/tests/**/*.test.ts']),

  // @dotdo/rpc package tests (Universal SDK Wrapper)
  createNodeWorkspace('rpc', ['packages/rpc/tests/**/*.test.ts']),

  // @dotdo/react package tests (React hooks and components - jsdom environment)
  {
    test: {
      ...sharedTestConfig,
      name: 'react',
      include: ['packages/react/tests/**/*.test.ts', 'packages/react/tests/**/*.test.tsx'],
      exclude: defaultExcludes,
      environment: 'jsdom' as const,
    },
    resolve: {
      alias: {
        ...(nodeResolveConfig?.alias || {}),
        '@dotdo/client': resolve(PROJECT_ROOT, 'packages/client/src/index.ts'),
        '@dotdo/react': resolve(PROJECT_ROOT, 'packages/react/src/index.ts'),
      },
    },
  },

  // Client context tests ($.db proxy for SaasKit)
  createNodeWorkspace('client-context', ['client/tests/**/*.test.ts']),

  // SDK client tests ($() function)
  createNodeWorkspace('sdk', ['sdk/**/*.test.ts']),

  // AI template literal API tests
  createNodeWorkspace('ai', ['ai/tests/**/*.test.ts', 'ai/**/*.test.ts']),

  // TypeScript compilation tests (RED TDD - verify type safety)
  createNodeWorkspace('typescript', ['tests/typescript/**/*.test.ts']),

  // Code conventions tests (file locations, naming, etc.)
  createNodeWorkspace('conventions', ['tests/conventions/**/*.test.ts']),

  // Agents SDK tests (Tool, Agent, Providers)
  createNodeWorkspace('agents', ['agents/**/*.test.ts']),

  // Pipe primitive tests (request-response middleware)
  createNodeWorkspace('pipe', ['primitives/pipe/**/*.test.ts']),

  // Machine primitive tests (durable state machines with XState)
  createNodeWorkspace('machine', ['primitives/machine/**/*.test.ts']),

  // FormBuilder primitive tests (form schemas, validation, conditional logic)
  createNodeWorkspace('form-builder', ['primitives/form-builder/**/*.test.ts']),

  // RateLimiter primitive tests (token bucket, sliding window, quota management)
  createNodeWorkspace('rate-limiter', ['primitives/rate-limiter/**/*.test.ts']),

  // FeatureFlags primitive tests (boolean flags, rollouts, targeting, variants)
  createNodeWorkspace('feature-flags', ['primitives/feature-flags/**/*.test.ts']),

  // SearchEngine primitive tests (inverted index, TF-IDF/BM25 scoring, facets)
  createNodeWorkspace('search-engine', ['primitives/search-engine/**/*.test.ts']),

  // CacheManager primitive tests (LRU/LFU/FIFO eviction, TTL, tags, tiers)
  createNodeWorkspace('cache-manager', ['primitives/cache-manager/**/*.test.ts']),

  // WebhookEngine primitive tests (delivery, retries, signatures, tracking)
  createNodeWorkspace('webhook-engine', ['primitives/webhook-engine/**/*.test.ts']),

  // AuditLogger primitive tests (audit logging, compliance, chain verification)
  createNodeWorkspace('audit-logger', ['primitives/audit-logger/**/*.test.ts']),

  // SessionManager primitive tests (session management, tokens, rolling sessions)
  createNodeWorkspace('session-manager', ['primitives/session-manager/**/*.test.ts']),

  // PermissionEngine primitive tests (RBAC/ABAC authorization, policies, inheritance)
  createNodeWorkspace('permission-engine', ['primitives/permission-engine/**/*.test.ts']),

  // EmailTemplater primitive tests (template engine, variable substitution, i18n)
  createNodeWorkspace('email-templater', ['primitives/email-templater/**/*.test.ts']),

  // Dashboard CLI tests (TUI dashboard for DO introspection)
  createNodeWorkspace('dashboard', ['dashboard/tests/**/*.test.ts']),

  // Agent tool adapters (Read, Write, Edit, Glob, Grep, Bash for Workers)
  createNodeWorkspace('agent-tools', ['lib/agent/tools/tests/**/*.test.ts']),

  // LLM API tests (OpenAI/Anthropic-compatible routing)
  createNodeWorkspace('llm', ['llm/**/*.test.ts']),

  // Streaming core tests (StreamBridge, pipelines integration)
  createNodeWorkspace('streaming', ['streaming/**/*.test.ts']),

  // Benchmarks (SQL parsers, etc.)
  createNodeWorkspace('benchmarks', ['tests/benchmarks/**/*.test.ts']),

  // Reliability tests (error handling, promise handling, resilience)
  createNodeWorkspace('reliability', ['tests/reliability/**/*.test.ts', 'tests/error-handling/**/*.test.ts', 'tests/error-logging.test.ts', 'tests/error-logging/**/*.test.ts']),

  // Platform behavior tests (subrequest limits, WebSocket limits, etc.)
  createNodeWorkspace('platform', ['tests/platform/**/*.test.ts']),

  // Vector search tests (VectorShardDO, similarity search)
  createNodeWorkspace('vector', ['tests/vector/**/*.test.ts']),

  // Iceberg metadata DO tests (metadata parsing, partition pruning)
  createNodeWorkspace('iceberg-do', ['tests/iceberg/**/*.test.ts']),

  // Security tests (audit, dependencies, etc.)
  createNodeWorkspace('security', ['tests/security/**/*.test.ts']),

  // DuckDB Iceberg extension tests (R2 Data Catalog integration)
  createNodeWorkspace('duckdb-iceberg', ['db/compat/sql/duckdb-wasm/iceberg/tests/**/*.test.ts']),

  // Usage metering system tests (counters, aggregation, limits)
  createNodeWorkspace('metering', ['services/metering/tests/**/*.test.ts']),

  // ============================================
  // Workers Environment Tests
  // ============================================

  // Runtime integration tests using Cloudflare Workers pool
  {
    extends: './tests/config/vitest.workers.config.ts',
    test: {
      ...sharedTestConfig,
      name: 'workers',
      include: [
        'api/tests/infrastructure/**/*.test.ts',
        'api/tests/routes/**/*.test.ts',
        'api/tests/middleware/**/*.test.ts',
      ],
      exclude: defaultExcludes,
      setupFiles: ['./api/tests/middleware/setup.ts'],
      // Workers tests need sequential execution for stability
      sequence: {
        concurrent: false,
      },
    },
  },

  // Worker integration tests (real miniflare runtime)
  {
    extends: './tests/config/vitest.workers.config.ts',
    test: {
      // Only use compatible settings from sharedTestConfig (avoid pool conflicts)
      globals: sharedTestConfig?.globals,
      name: 'workers-integration',
      include: ['workers/**/*.test.ts'],
      exclude: [...defaultExcludes, 'workers/observability-tail/**', 'workers/do-rest-integration.test.ts'],
      sequence: { concurrent: false },
      // Override pool options to use workers-specific wrangler config
      // Type assertion needed for @cloudflare/vitest-pool-workers specific options
      poolOptions: {
        workers: {
          wrangler: { configPath: resolve(PROJECT_ROOT, 'workers/wrangler.test.jsonc') },
          // Note: isolatedStorage disabled due to storage stack issues with proxy handler tests
          // Tests don't rely on storage state between runs
          isolatedStorage: false,
          singleWorker: true,
        },
      } as unknown as Record<string, unknown>,
    },
  },

  // DO integration tests (DOBase REST router with real SQLite storage)
  {
    extends: './tests/config/vitest.workers.config.ts',
    test: {
      // Only use compatible settings from sharedTestConfig (avoid pool conflicts)
      globals: sharedTestConfig?.globals,
      name: 'do-integration',
      include: ['workers/do-rest-integration.test.ts'],
      exclude: defaultExcludes,
      sequence: { concurrent: false },
      // Override pool options to use DO-specific wrangler config with SQLite
      // Type assertion needed for @cloudflare/vitest-pool-workers specific options
      poolOptions: {
        workers: {
          wrangler: { configPath: resolve(PROJECT_ROOT, 'workers/wrangler.do-test.jsonc') },
          // Note: isolatedStorage disabled due to storage stack issues with DO SQLite
          // Tests use unique namespaces (uniqueNs()) for isolation instead
          isolatedStorage: false,
          singleWorker: true,
        },
      } as unknown as Record<string, unknown>,
    },
  },

  // DuckDB WASM tests - require Workers runtime for WASM instantiation
  {
    extends: './tests/config/vitest.workers.config.ts',
    test: {
      ...sharedTestConfig,
      name: 'duckdb-wasm',
      include: ['db/compat/sql/duckdb-wasm/tests/**/*.test.ts'],
      exclude: defaultExcludes,
      // Workers tests need sequential execution for stability
      sequence: {
        concurrent: false,
      },
    },
  },

  // DuckDB VSS (Vector Similarity Search) extension tests
  {
    extends: './tests/config/vitest.workers.config.ts',
    test: {
      ...sharedTestConfig,
      name: 'duckdb-vss',
      include: ['db/compat/sql/duckdb-wasm/vss/tests/**/*.test.ts'],
      exclude: defaultExcludes,
      // VSS tests need longer timeout for extension loading
      testTimeout: 30_000,
      hookTimeout: 30_000,
      // Workers tests need sequential execution for stability
      sequence: {
        concurrent: false,
      },
    },
  },

  // DuckDB FTS (Full Text Search) extension tests
  {
    extends: './tests/config/vitest.workers.config.ts',
    test: {
      ...sharedTestConfig,
      name: 'duckdb-fts',
      include: ['db/compat/sql/duckdb-wasm/fts/tests/**/*.test.ts'],
      exclude: defaultExcludes,
      // FTS tests need longer timeout for extension loading
      testTimeout: 30_000,
      hookTimeout: 30_000,
      // Workers tests need sequential execution for stability
      sequence: {
        concurrent: false,
      },
    },
  },

  // TaskQueue primitive tests (background job queue)
  createNodeWorkspace('task-queue', ['primitives/task-queue/**/*.test.ts']),

  // @dotdo/duckdb-worker package Workers tests
  {
    extends: './tests/config/vitest.workers.config.ts',
    test: {
      // Only use compatible settings from sharedTestConfig (avoid pool conflicts)
      globals: sharedTestConfig?.globals,
      name: 'duckdb-worker-workers',
      include: ['packages/duckdb-worker/tests/workers/**/*.test.ts'],
      exclude: defaultExcludes,
      // Workers tests need longer timeout for WASM loading
      testTimeout: 30_000,
      hookTimeout: 30_000,
      // Workers tests need sequential execution for stability
      sequence: {
        concurrent: false,
      },
      // Override pool options to use package-specific wrangler config
      // Type assertion needed for @cloudflare/vitest-pool-workers specific options
      poolOptions: {
        workers: {
          wrangler: { configPath: resolve(PROJECT_ROOT, 'packages/duckdb-worker/wrangler.jsonc') },
          isolatedStorage: true,
          singleWorker: true,
        },
      } as unknown as Record<string, unknown>,
    },
    resolve: {
      alias: {
        '@dotdo/duckdb-worker': resolve(PROJECT_ROOT, 'packages/duckdb-worker/src/index.ts'),
      },
    },
  },
])
