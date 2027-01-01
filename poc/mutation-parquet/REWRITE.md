# dotdo rewrite and the global index

17 December 2026 · Proposed implementation plan · [Experiments and commands](README.md)

**[Start the orchestrator](handoff/START.md)** · [Execution guide](handoff/EXECUTION.md) · [Gate ledger](handoff/STATE.md) · [Measure optimization results](handoff/SCORE.md)

**Start with one working transaction and follow it to a verified cross-object read.** Build the durable part of `digital-objects` alongside the new dotdo runtime. Keep the existing `ai-database` entry point. Use the current Parquet codecs behind a narrow interface. No coordinated rewrite of three packages is needed.

The first demo runs one business locally with two SQLite owners, one namespace, two branches and a second unauthorized tenant. Two writers link documents to the same external URL. Run a query, edit and unlink one record, replay an old batch, restart, then query again. Show the source versions the answer covers. Repeat via real Pipelines and R2 in an isolated preview. No ClickHouse process is required.

## Where the rewrite stands

| Area | Current code or evidence | Missing for the first release |
|---|---|---|
| Runtime | This checkout is `de1e38a5`. [Wrangler](../../wrangler.jsonc) enters [worker.ts](../../worker.ts) and [the older DO](../../do/DO.ts). [Entity storage](../../do/handlers/storage.ts) defaults to memory. The parallel [v4 workspace](../../pnpm-workspace.yaml) contains a [business runtime](../../packages/do/src/index.ts) and [buffered events](../../packages/events/src/index.ts). | Choose one new composition root, invoke it from dev and preview, and test it through public calls. A timer that flushes events cannot provide durable CDC. |
| Primitive | In `primitives.org.ai` at `ff3be3b` the [worker connection](../../../primitives.org.ai/packages/digital-objects/src/worker.ts) uses memory. A [separate SQLite implementation](../../../primitives.org.ai/packages/digital-objects/src/ns.ts) models relationships as actions and rejects domains as namespace IDs. [DatabaseDO](../../../primitives.org.ai/packages/ai-database/src/worker.ts) already models data and relationships separately. | One transactional owner implementation with a signed-off migration boundary. No parallel mutable stores. |
| Transport | [48,000 changes recovered from 12 references](transport/notice.md) plus a matched 48,000 full records on Semantics.dev. [Replay](replay.mjs) repairs gaps and missing suffixes locally. | Connect real owner commits to a continuously running consumer. Compare source and sink even when every send succeeded. |
| Query | [Local projection](local.mjs), [range reads](reader.mjs), [reverse coverage](reverse.mjs), [map/reduce](mapreduce.mjs) and [branch overlays](branches/README.md) exist. [Hosted bursts](OPTIMIZATION.md) reached a median 6,393/s on the 15k inline fixture. | The benchmarks use synthetic producers. One production namespace under sustained load, authorization and compaction is unproved. No sustained application-to-query throughput claim. |
| Identity | [Round trip](mobility/README.md) exercised three physical owners for one logical object. [Cost detector](placement/README.md) is advisory. | Replace fixed scope, shared trust and in-memory transfer orchestration. Keep automatic moves disabled until recovery, residency and real workload economics pass. |

The [December platform draft](../../../platform/docs/architecture/stack.md) identifies dotdo as the open runtime and `platform.do` as the managed service. Its suggested package split is a proposal. This plan extends the private read path with rebuildable Parquet projections under [DB-7](../../../platform/spec/database.md). The [detailed object design](../../../data/docs/research/2026-12-15-scrape-recon/design/digital-objects-and-clickhouse.md) and [frozen schema](../../../data/docs/research/2026-12-15-scrape-recon/results/ch-r2-schema.sql) remain compatibility inputs. Sibling links describe local checkouts, including work in progress.

## One mutation, three different indexes

```mermaid
flowchart TD
  User[dotdo API or ai-database adapter] --> R[Resolve logical object and check policy]
  R --> O[SQLite owner commits state, receipts and log]
  O -->|small batches| P[Mutations stream in Pipelines]
  P -->|optional full records| C[Basin Catalog Iceberg table in R2]
  C --> SQL[Basin SQL historical analytics]
  O -.->|large immutable batches| S[Private R2 log segments]
  S -.->|verified references| P
  P --> B[R2 inbox by stream and version]
  B -->|notification and periodic reconciliation| V[Validate scope, source order and digests]
  O -.->|optional direct copy of committed batch| V
  V --> W[Sorted docs and outgoing rels by owner range]
  W --> H[Conditional namespace and branch head]
  H --> X[Shared incoming index by target and verb]
  H --> Q[Authorized Worker queries]
  X --> Q
  B --> A[Optional ClickHouse analytics and audit]
  O --> T[Separate object telemetry stream]
  T --> I[Inventory and observation history]
```

1. **Routing registry.** Resolve an immutable logical owner to a physical namespace/class, ID or service address and writer epoch. Keep the strongly consistent decision in a registry partition per parent or hash range. Cache routes and refresh on a stale epoch. Only a fenced cutover changes the route.
2. **Global object inventory.** Derive a private searchable view of placement history, names, aliases, requested region, jurisdiction, observed colo and time, runtime, counts, usage, last audited position and recovery references. A late observation cannot replace a newer sample or a different owner's route. [Telemetry design](mobility/README.md#observing-a-running-object).
3. **Global data index.** Materialize docs and outgoing relationships per namespace and branch. Independently compact backlinks across sources by canonical target and verb. Publish a complete allowed source list and version vector for each query. Only this index serves cross-object data reads.

Keep the names distinct. A domain with an optional base path identifies a namespace. A stable owner key identifies a shard within it. A record has one writer at a time. The physical DO identity may change. Tenant, environment, branch, owner, data generation and per-owner sequence scope the history. The routing epoch fences writers. A verified move can preserve data generation and sequence continuity. A restore that discards history requires an externally allocated generation and corrections or a full new base. Never compare unrelated owners by clock time.

### Resolve order before enabling many writers

[DB-28 and DB-29](../../../platform/spec/database.md) require gapless, resumable namespace events. Independent owners only prove per-owner order. **Start with one owner wherever strict commit order is contractual.** Still split sorting, encoding, reverse indexing and compaction across many DOs. In parallel, test the multi-owner projection with ten and then one hundred producers.

For ordered publication, a namespace sequencer can append descriptors of already committed, contiguous owner batches. Allocate dense namespace offsets and persist the descriptor in one transaction. Deduplicate by source interval plus hash, reconstruct offsets on replay and resume inside a batch. This serializes descriptors once per batch. It defines publication order. It cannot establish a global order at the earlier independent SQLite commit instants. Keep strict multi-writer operation gated until the spec accepts publication order or a coordinated write protocol proves the stronger guarantee.

## Package boundaries

| Package | Work on the critical path | Work that can wait |
|---|---|---|
| `digital-objects` | Introduce a Worker-only durable implementation and portable contracts alongside 1.x. Accept hostname and base-path namespaces. Own SQL records, explicit links, receipts, action steps, tombstones, chained versions, retry and replay. | Switching existing consumers, retiring memory and removing legacy exports are later compatibility releases. |
| `dotdo` | Compose a new runtime and local runner in an isolated workspace package. Own routing, policy, query consistency and the projection adapter. Share the same owner and projector between environments. | Retire `@dotdo/do` and older CLI paths after consumer parity. Keep managed provisioning in platform.do. |
| `ai-database` | Preserve [DB(schema, {provider})](../../../primitives.org.ai/packages/ai-database/src/schema.ts). Add a narrow adapter once direct runtime tests pass. Send commands and fresh reads to the owner. Send explicit snapshot reads to the query layer. | Move duplicate storage behind the new provider. Preserve older library backends and type imports while callers migrate. No query language or AI rewrite. |
| `parquedb` | No required dependency for the private index. Keep [pinned codecs](package.json) behind read-range, write-segment and publish-head functions. | Evaluate the [datasets.do reboot](../../../../.codex/worktrees/m3-publisher/datasets.do/parquedb/src/r2-store.ts) for shared codecs and [explicit public promotion](promote.mjs). Keep customer data out of public releases. |
| GitX, ClickHouse, DuckDB | No dependencies for the local core. Preserve stable commit IDs, full version rows and replay. | [GitX snapshot projection](branches/edge-gitx.md), large scans, hosted analytics and serving approved static data are independent consumers. |
| `@dotdo/analytics` | Optional [R2 SQL historical engine](../../packages/analytics/README.md) for Cloudflare-only deployments. A [private parallel Iceberg test](basin/README.md) verified retries, scope and deleted rows. | Move from the synthetic producer to audited owner batches. Validate a complete per-owner cut before offering an as-of guarantee. Benchmark queries and visible lag against ClickHouse at matched data volumes. |

The [stack proposal](../../../stack/docs/packages/proposals/dotdo/README.md) supplies the last-item reservation scenario. Its sample APIs are aspirational. Use that scenario as the first consumer test. For reuse, inspect `git -C ../primitives.org.ai show 933195a:packages/ai-database/src/sqlite-store.ts` from the dotdo root. That later branch already shares SQL executors. Extract the small executor and statements that pass conformance, without importing the entire branch or making the primitive depend on `ai-database`. Require synchronous atomic storage on the owner path. The [existing provider](../../../primitives.org.ai/packages/ai-database/src/digital-objects-provider.ts) and [reverse adapter](../../../primitives.org.ai/packages/digital-objects/src/ai-database-adapter.ts) need compatibility tests for types, link direction and unlink history.

Use the [plain string relationship reader](../../../../.codex/worktrees/m3-publisher/datasets.do/parquedb/src/range-rels.ts) only behind benchmarks. An exploratory cold read over 4,096 distinct URLs needed 209,612 bytes of footer and 1,516 bytes of data from a 255,904-byte file. Test sparse block bounds or a paged dictionary before adopting it. The integer graph layout needs a reversible mapping for arbitrary URLs. The [older package](../../../parquedb/src/engine/do-read-path.ts) uses a different whole-table layout.

## Delivery plan

These are proposed increments with independent acceptance tests. Start 1, then run 2 and 3 in parallel against its fixtures. 4 and 5 can proceed independently once 2 and 3 agree on the format. Begin 6 alongside 4. Gate 7 on all three. Assign code to its owning repository once the interface passes the consumer test.

| Step | Owning code and work | Exit test |
|---|---|---|
| 1. Freeze the wire format and read guarantees | dotdo conformance fixtures plus portable `digital-objects` contracts. Define scoped identity, explicit edge adds/removals, receipt, digest chain, source head and complete cut. Separate `current`, `atLeast(receipt)` and `asOf(commit)`. | Encode and decode a real reservation, update, unlink, tombstone and retry. Preserve raw data text and 64-bit values. Reject unknown versions, mutated retries and mismatched scopes. Demonstrate the existing missing outbox with a failing restart test. |
| 2. Implement the owner | `digital-objects/worker` in primitives.org.ai. In one SQLite transaction check authority, policy, action/step key and expected version, update docs and rels, append history and delivery work, save the receipt. Use a durable alarm plus a sweep of pending sources. | Lose the response for the last print, restart and retry. One sale, one receipt, one mutation. Another order sees sold out. Forced rollback leaves no edge or log entry. Refuse writes at backlog cap without deleting history. |
| 3. Build a local index package | dotdo. Port [reader](reader.mjs), [projector](projector.mjs), [catalog](catalog.mjs) and [reverse queries](reverse.mjs) under the shared contract. Use a file-backed Miniflare bucket plus a plain inspectable archive. Build the same verified input handler for local files and hosted notifications. | Two owners with colliding local IDs in separate scopes, public URL targets and a forbidden tenant. Exact results across duplicate, missing, late, out-of-order and conflicting rows. Rebuild from files into an empty bucket and compare logical results and positions. |
| 4. Ship the local runtime slice | dotdo composition root and `dotdo dev`. One command starts the real Worker and persistent SQLite, loads a definition and drives the file sink. Add the `ai-database` adapter and CLI status for committed, delivered, audited and published positions. | Run the demo through the public DB API, restart and query by ID, equality, outgoing edge, exact target, domain and base path. A balance check goes to the owner. Stop projection and prove an unmet freshness request waits, falls back safely or fails explicitly. |
| 5. Connect hosted Pipelines and R2 | dotdo preview on Semantics.dev. Private versioned mutation binding, R2 inbox, prefix-limited notification consumer, dead letters, periodic reconciliation and replay. Start with full rows. Add immutable references and direct delivery only after the baseline passes. | Stop the consumer, drop a final batch, inject a schema mismatch, replay a notification and crash between file upload and head publication. Restart and prove complete source equality from sink bytes. Verify a second reader sees one committed head. |
| 6. Make branches useful in the first release | dotdo and primitive owners. Fork a pinned commit, isolate variant overlays and reverse reads, require an expected head and conflict report on merge. Apply promotion to live through authorized idempotent owner commands. | Fork during ingest, edit the same record in both branches, reject silent conflict, explicitly resolve, resume an interrupted promotion. Verify private indexes, old cuts and other variants. The current [local merge](branches/README.md) only moves a projection ref. |
| 7. Shadow production reads | dotdo + platform operations. Backfill at an audited boundary, follow the live tail, compare authorized answers with owner truth at the same cut, then enable by namespace and query kind. | Pass the sustained gate below. Roll back via the read flag or a prior compatible head. Continue logging while rolled back. Never serve a prior head as a fresh balance. |

### Contract and operating rules

The optional Cloudflare-only analytics path takes full mutation rows into an Iceberg sink, with a separate namespace for its tables. Keep the fast point and graph indexes on ordinary immutable Parquet. When the transport carries only sealed segment references, expand them into actual rows before querying history. A references-only table can answer ingestion questions but cannot aggregate the underlying business records. Reuse one stream if the full schema matches. Charge extra sinks separately. [Test setup and measurements](basin/README.md) use a separate private stream to leave existing pipelines untouched.

* Keep the frozen `versions` fields, including `ns, branch, type, id, event, ts, actor, session, act, step, source, obj, gen, seq, deleted, rels, data, content, h`. Introduce a versioned envelope for tenant, environment, stable owner, routing epoch, schema, previous digest and canonical record digest. Use lossless wire representations and explicit translation to the frozen ClickHouse columns. The existing `h` covers data and content only. Chain scope, order and link deltas too. Keep requests, actions, artifacts and telemetry distinct. The unified `events` view lacks the payload needed for replay.
* Treat the [Pipelines send response](https://developers.cloudflare.com/basin-pipelines/streams/writing-to-streams/) as a producer acknowledgement. Audit source heads and interval hashes against actual [R2 sink files](https://developers.cloudflare.com/basin-pipelines/sinks/available-sinks/r2/). Track the consumer's highest contiguous durable position per owner. Audit missing suffixes even with no subsequent writes. Keep immutable history, release local outbox space only after audit and required consumer acknowledgement. Quarantine conflicts. Use disjoint prefixes for intake, projected files, reverse files, heads and telemetry to avoid recursive [notifications](https://developers.cloudflare.com/r2/buckets/event-notifications/).
* The default local delivery writes validated batches to temporary files, flushes and atomically renames them, then invokes the same reader. A restart rescans. This is a proposed extension to the current [local harness](local.mjs). Do not depend on Miniflare emulating Pipelines or on ClickHouse. Large bulk dataset imports continue directly to files. Their coordinator emits manifests.
* Publish immutable sorted fragments for `[ns]/docs` and `[ns]/rels` with a single conditional head per scope and branch. Pin the complete source map and policy before following any reference. Store per-source coverage in the incoming index. For uncovered changes, reconcile outgoing files including removals. If a covered index is newer than the requested cut, use an earlier compatible index or scan that cut. If required files are missing, return an explicit unavailable result. [Global and namespace policy overrides](policy.mjs) may defer reverse work. They may never hide matching rows. A public target URL confers no right to see its sources.
* Start with the simplest owner and independent projector partitions. Use hash ranges for documents, target plus verb for reverse edges, and an extra source range for a hot target. Merge only manifests centrally. At high fan-in, split re-sorting and compression across the already active writers. Partitioned reverse compaction and smaller cached indexes come before more coordinators.
* For a faster path, directly deliver the very same committed intervals to the projector. Reconciliation still uses durable history. For high volume, seal a log segment first, then send a key, interval, byte count and digest. Never substitute a current-state snapshot for the log. [Transport economics](transport/notice.md) depend on segment fill time and retention.

### Sustained gate and release boundaries

Start with one producer and one writer. Run 10 and 100 producers against a single namespace, each with 1, 4 and 16 projection workers. Compare full rows, direct plus archive and references at matched offered rates. Run the winning configurations for at least an hour through compaction. Include one hot URL, a lagging source, namespace policy changes, restore, branch contention and a consumer restart. Treat the old 792/s appends and 6,393/s publication burst as different baselines.

Report accepted, durably committed, sink-verified and fully queryable changes/s separately. Measure p50/p95/p99 commit-to-query latency, oldest pending age, cold and warm read bytes including the footer, SQLite rows written, billed duration, peak memory, storage growth and dollars per million verified mutations at 10× rate steps. Require zero missed or extra authorized rows, zero cross-scope leaks, bounded backlog and memory, replay parity, successful rollback and an agreed freshness budget per query type. Reject a speedup that moves work beyond the measured endpoint. Benchmark a 10× improvement as a goal.

**Later work** includes automated relocation, continuous multi-writer strict ordering if required, native Git push and clone, deep analytics, public asset deployment, vector search and reachability-aware pruning of derived files. Reserve branch, generation, placement and version fields from day one. None of those later projects blocks the first receipt-to-read test.
