# dotdo runtime preview

The private runtime runs one Worker bundle against SQLite Durable Objects and R2. Miniflare uses persistent local storage and a plain archive. No ClickHouse server is required.

## Compatibility and isolation

| Surface | Behavior | Boundary |
|---|---|---|
| `digital-objects/worker` | Keeps the existing 1.x service and adds a durable class | Legacy memory data stays in its original store. No automatic conversion. |
| `digital-objects/durable-contract` | Version 1, decimal UInt64 sequence and content hash, explicit forward deltas, canonical SHA-256 chain | Raw JSON text is preserved. The frozen v1 export requires an isolated scope, disjoint IDs across types and a 24-bit generation plus 40-bit position. |
| `connect(url, token).owner(scope, owner)` | Fresh reads and conditional writes, immutable receipts and journal | One writer per typed ID, selected by the frozen roster. A session renewal retains the authenticated actor. |
| `client.query(scopes, selector, options)` | Exact point, top-level scalar equality and bidirectional graph | Default reads the current published cut or the configured rollback pin. `atLeast` checks receipt coverage. `asOf` explicitly selects one immutable commit per requested scope. |
| `DB(schema, {provider})` | `createDurableProvider` from `ai-database/durable` supports direct commands, fresh get and explicit read-only snapshots | Use `provider.snapshot({atLeast:[receipt]})` for graph, list and predicates. Unsafe JS integers and unsupported fuzzy link metadata are rejected. |
| Ordering | Strict namespace order requires one owner, resumable by `history(after, limit)` | Multiple owners provide a complete vector of local positions. There is no cross-owner commit clock. |
| Fork and promotion | Persist a private branch plan and apply through guarded authoritative commands | Materialized fork copies live rows and links. It excludes source action history. Multi-owner writes can partially commit. Resume the exact plan after a lost response, replan after a concurrent edit. |

Grant scopes by tenant, environment, namespace, branch and variant. The Worker obtains actor, session, capabilities and roster from server configuration. A public URL never grants access to the source of an edge. Keep read pins out of business decisions. Read stock and balances on the current owner.

## Local use

Use Node 22.23.3 or a compatible version with native TypeScript and loopback access. Keep the prepared repositories adjacent. In the primitives checkout run `pnpm --filter primitives --filter digital-objects --filter ai-database... install --frozen-lockfile --ignore-scripts`, then `pnpm -r --filter ai-database... exec tsc -p tsconfig.json`. In `dotdo/packages/runtime` run `npm ci`, `npm run build`, `npm run typecheck` and `npm test`. The runtime lock is isolated from the historic monorepo root lock.

Run `node dist/cli.js dev` or use the local package bin `dotdo dev`. The default grants a synthetic shop with one owner. Supply `--definition spaces.ts` for a TypeScript module exporting a default array of spaces. Select `--dir` for a separate state directory or `--port 0` for an available loopback port. Local credentials and state in that directory are private. Use the URL and token in `dev.json` for the local client. Sessions expire after 24 hours. Restart to renew the local session.

Run `dotdo status` to inspect committed, delivered, audited and published heads and backlog. `dotdo sync` performs an explicit audit and publication. Start with `--pause-projection` to exercise recovery. Owner alarms may still deliver to the archive. The next sync checks the complete journal cut, replays missing intervals and refuses an invalid file. See [projection constraints](src/projection/README.md) and the [restart test](test/cli.test.ts).

## Rollback rehearsal

Save the last verified pin for each affected scope. An operator calls `client.setReadPin(scope, kind, previous.commit, null)`. The last argument is the expected current flag. Use a prior flag value when replacing one. A scoped rollback affects default reads of that kind. It leaves owner logging, audit, publication and explicit history active. A freshness requirement beyond that cut fails. Verify the effective returned pin, owner status and continuing journal. Compare current and historical results with owner truth at their actual positions. After the current cut is healthy, call `client.setReadPin(scope, kind, null, previous.commit)` and verify the new receipt with `atLeast`. See [replay and rollback](test/replay.test.ts).
