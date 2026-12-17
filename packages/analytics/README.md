# @dotdo/analytics

Real-time queries use the configured organization and Durable Object. Historical queries use the configured organization. Both preserve caller filters and reject a conflicting scope before contacting the engine.

`getMaterialized(name)` caches a real-time result for the registered view's `refreshInterval` in milliseconds. Concurrent readers share one query and receive separate copies. The cache belongs to one `Analytics` instance. Use `refreshMaterializedView(name)` to refresh early or register the view again to discard its cached result.

## Local usage

`SQLiteUsage` records usage by organization and event ID. Replaying a matching event is safe. Conflicting values fail. Queries use half-open periods and UTC time buckets. Organization meters aggregate across objects. An individual object reads its own events.

The old `usage_events` table had no organization column. An empty table is renamed to `usage_events_legacy` on first use. If it contains data, initialization stops without changing the table. Before enabling the new meter, preserve that table under a different name and replay the events with verified organization and object IDs, original event IDs and timestamps.

## Optional historical queries on Cloudflare

`R2SqlEngine` implements the historical `QueryEngine` interface using the Basin SQL HTTP endpoint. It expects a private, append-only Iceberg table in Basin Catalog. An ordinary R2 prefix of Parquet files cannot be used directly. Other engines can still serve real-time or local queries.

Build an engine on the server for one authorized tenant, environment, namespace, branch and generation. Keep credentials in a Worker secret. Bind the tenant to the same trusted organization used for authorization.

```ts
import { Analytics, R2SqlEngine } from '@dotdo/analytics'

const historicalEngine = new R2SqlEngine({
  accountId: env.ACCOUNT_ID,
  bucket: env.ANALYTICS_BUCKET,
  token: env.BASIN_SQL_TOKEN,
  namespace: 'dotdo',   // Iceberg namespace
  table: 'mutations_v1',
  scope: {
    tenant: auth.orgId,
    ns: auth.ns,        // business namespace
    environment: auth.environment,
    branch: auth.branch,
    gen: auth.generation,
  },
})
const analytics = new Analytics({ historicalEngine, orgId: auth.orgId })
const result = await analytics.queryHistorical({
  metrics: ['mutationsByType'],
  period: { start, end }, // Date objects, start included and end excluded
})
```

Use exactly one metric. `mutations` returns a single `{ mutations }` row. `mutationsByType` returns `{ type, mutations }` rows and rejects more than 500 groups. Both include deletion events. Calling `historicalEngine.query()` directly also exposes typed `metrics.bytes_scanned` and `metrics.files_scanned`. The engine accepts no raw SQL, arbitrary filters or time groupings. An optional `filters.orgId` must equal the configured tenant.

The table needs required string fields `tenant`, `ns`, `environment`, `branch`, `obj`, `type`, `h` and integer fields `gen`, `seq`, `ts_ms` (Unix milliseconds). The producer must set `h` to a digest of the **whole committed mutation**. The query groups by `(obj, gen, seq)` within the period, counts retries once and rejects divergent hashes or types at the same position. A references-only stream must first be expanded into this schema.

Counts cover rows visible to Basin SQL at query time. `computedAt` records client completion. To promise complete results through a particular version, the application must separately verify the source and sink positions. Use the owner for a fresh transactional read.

Run `npm --prefix packages/analytics test` from the repository root with Node 22.13 or later. The R2 SQL tests execute generated statements on an in-memory SQLite fixture with a simulated HTTP transport. No account is needed.
