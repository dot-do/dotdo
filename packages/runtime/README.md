# dotdo runtime preview

The private runtime uses SQLite Durable Objects for authoritative writes and R2 Parquet files for published queries. Miniflare runs the Worker on loopback with a local archive. Local operation requires neither ClickHouse nor hosted services. This package is private. The only hosted target covered here is a disposable synthetic Semantics.dev preview.

## Local start

Use Node 22.19+ with native TypeScript, pnpm, npm and adjacent `dotdo` and `primitives.org.ai` checkouts. For a first build, follow the [scoped install](RUNBOOK.md#local-install-and-verification). From `packages/runtime` in the built checkout, run the following in one terminal.

```sh
node dist/cli.js dev --port 0 --dir .dotdo --pause-projection
```

Wait for `ready`. In a second terminal in the same directory, run this smoke test against a fresh default shop. It checks a conditional create, replay of the identical command and an incoming edge at the resulting pin.

```sh
node dist/cli.js status --dir .dotdo
node --input-type=module-typescript <<'TS'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {connect} from '@dotdo/runtime'
import {writer} from '@dotdo/runtime/definition'

const session = JSON.parse(await readFile('.dotdo/dev.json', 'utf8'))
assert.equal(new URL(session.url).hostname, '127.0.0.1')
const client = connect(session.url, session.token)
const [space] = session.spaces
const command = {
  act:'seed', key:'poster-1', step:0, event:'created', type:'Edition', id:'1',
  expected:'0', data:'{"remaining":1}',
  rels:[{verb:'shownAt', ref:'gallery:main', deleted:0 as const}]
}
const owner = client.owner(space, writer(space, command.type, command.id))
const receipt = await owner.mutate(command, 1)
assert.deepEqual(await owner.mutate(command, 1), receipt)
const pin = await client.sync(space)
const result = await client.query([space], {kind:'incoming', target:'gallery:main'},
  {asOf:[pin.commit], atLeast:[receipt]})
assert.deepEqual(result.rows.map(row => row.id), ['1'])
console.log({seq:receipt.seq, commit:pin.commit})
TS
node dist/cli.js sync --dir .dotdo
```

Expect sequence `"1"` and zero pending changes. Stop the first process with Ctrl-C. To resume automatic publication, restart it without `--pause-projection` and use the same private state directory. Never commit or share `dev.json`. See the [restart test](test/cli.test.ts) and [external package test](test/package.test.ts).

## Compatibility and isolation

| Surface | Behavior | Boundary |
|---|---|---|
| `digital-objects/worker` | Retains the existing 1.x service and adds a durable class | Legacy memory data stays in its original store. No automatic conversion. |
| `digital-objects/durable-contract` | Version 1, decimal UInt64 positions and content hash, explicit forward deltas, canonical SHA-256 chain | Raw JSON text is preserved. The frozen v1 export requires an isolated scope, disjoint IDs across types and a 24-bit generation plus 40-bit position. |
| `connect(url, token).owner(scope, owner)` | Fresh reads, conditional writes, immutable receipts and journal | Use `writer(space,type,id)` from `@dotdo/runtime/definition`. Keep the roster and its order fixed. |
| `client.query(scopes, selector, options)` | Point, top-level scalar equality and bidirectional graph | Defaults follow published heads or a per-kind rollback flag. `atLeast` requires coverage. `asOf` selects one immutable commit per scope in request order. |
| `client.querySession(scopes, selectors, {asOf})` | Up to eight probes with shared request-local reads | Every probe uses the same explicit cut. Any failure rejects the batch. |
| `DB(schema, {provider})` | `createDurableProvider` from `ai-database/durable` supports direct commands, fresh get and explicit read-only snapshots | Use `provider.snapshot({atLeast:[receipt]})` for graph, list and predicates. Unsafe integers and unsupported fuzzy link metadata are rejected. |
| Ordering | Strict order requires a single owner, resumable by `history(after, limit)` | Multiple owners provide a vector of local positions. There is no cross-owner commit clock. |
| `@dotdo/runtime/branches` | Fork live rows and links from an immutable cut. Promote or undo with guarded commands. | Source action history stays on the source. Multi-owner plans can partially commit. |

Each grant covers tenant, environment, namespace, branch and variant. Readers can see raw owner history in that scope. A public edge target grants no access to the source. Use the current owner for stock or balance decisions.

## Operations

- See [the release evidence](../../poc/mutation-parquet/handoff/RELEASE.md), [latency distributions](bench/LATENCY.md) and [local archive comparison](bench/ARCHIVE-LANES.md).
- Follow the [runbook](RUNBOOK.md) for replay, audit, rollback, restore, backup boundaries and verified preview teardown.
- See [projection behavior and budgets](src/projection/README.md), [branch rehearsal](preview/BRANCHES.md) and [operator telemetry](TELEMETRY.md).
- Check the [trial protocol](bench/PROTOCOL.md) and [evidence ledger](../../poc/mutation-parquet/handoff/STATE.md) before interpreting a measured result.
