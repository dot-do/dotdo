# Initial experiment with one namespace, many Durable Objects and two Parquet tables

This captures the first local measurements with whole-file rewrites. See the [current results](README.md) for incremental writes, pooled reverse edges, strict batches, hosted runs and costs. The drivers now use the newer implementation.

Local experiment · December 17, 2026 · synthetic inputs · dotdo at `de1e38a5` plus this folder

**Keep one authority per record and one published snapshot per namespace and branch.** A namespace can contain many owners. Readers see logical `docs` and `rels` tables. Each table can start as a single file and grow into independently sorted, compressed segments. A small catalog commits references to both tables and their source positions together. No coordinator needs to collect the rows to write a final file.

With **100 source DOs in one namespace**, four local writers published **15,945 mutations/s** at the median. Adding a second layout of incoming edges partitioned by target lowered this to **12,150/s**. A single writer with both directions colocated published **6,675/s**. These are short local bursts in Miniflare. Cloudflare throughput, steady-state lag and cost remain open.

## What ran

```mermaid
flowchart LR
  A[10 or 100 SQLite source DOs] -->|committed batches| W[1 or 4 projection DOs]
  F[Replayed R2 files] -->|same intake| W
  W -->|sort and Snappy compress| P[Immutable docs and rels segments]
  P -->|outgoing edges| R[Reverse index DOs by target]
  A -->|later edge changes only| R
  R --> I[Base plus short reverse runs]
  P -->|receipts| C[Namespace catalog]
  I -->|receipts| C
  C -->|pin once| Q[Worker point and graph reads]
  C -->|pin once| M[Mapper DOs then reduce]
  P -->|approved public fields only| S[Static release and Snippet]
```

The diagram combines the experiments. The replay test supplies synthetic R2 notifications. The performance runs use direct batches. The public demo consumes an exported snapshot. The catalog and final reduction run in Node. The source, projection, reverse-index and mapper DOs run in workerd. Each writer process has a private Miniflare R2 partition. The namespace catalog in partition zero points across them. Service bindings forward the shuffle packets over local loopback. In a shared R2 bucket use separate staging prefixes and one conditional catalog key.

## Same namespace under load

[Raw bulk results](results/fanin.json) · [Driver](fanin.mjs) · [Source and inverse builder](bulk.mjs) · [Catalog](catalog.mjs)

Every trial starts new local processes. Each inserts 8,000 documents in 100 batches of 80, about 5.9 MB of input. Each document has one cross-owner edge and one status edge. The base contains 8,000 doc rows and 32,000 directed edge rows. All layouts use eight docs and eight rels buckets in total. Each producer sends one batch at a time. Starting workerd and preparing fixtures are outside the timer. The first source write, SQLite log and validation, materialization, sort, compression, R2 writes and catalog commit are inside. There is one bulk flush after intake.

| Source DOs | Writers | Published mutations/s, median of 3 | Range | With additional target index, median |
|---:|---:|---:|---:|---:|
| 10 | 1 | 6,561 | 6,532–7,149 | Already one destination |
| 10 | 4 | 17,625 | 13,651–17,985 | 13,321 |
| 100 | 1 | 6,675 | 6,305–6,719 | Already one destination |
| 100 | 4 | 15,945 | 15,393–16,794 | 12,150 |

With four writers, a base release supports incoming reads by asking each writer. The optional second pass reads the outgoing rows and redistributes them by target. It keeps the original incoming rows as a control. The combined rate includes **two** catalog commits. A deployment could omit that duplicate index and commit only the final layout. The fixture deliberately holds total work fixed while varying producer concurrency. It does not establish the maximum load from 100 independently saturated DOs.

### Relationships as indexes

The same adjacency key handles `near` and `idx:Place.status`. For example, an open document emits `(src-000:p000000, idx:Place.status, string:open)`. Reversing it gives a posting list of matching document IDs. A move from open to closed emits an explicit removal and an addition. The source supplies those changes in this experiment. Derive them transactionally from the old and new values when integrating a schema.

All three paths returned **the identical 2,048 open IDs** in the 100-source, four-writer case. Counts include Parquet footers and exclude the once-pinned 9,174-byte catalog.

| Query | Writer partitions | Files | Groups selected | Range GETs | Bytes |
|---|---:|---:|---:|---:|---:|
| Filter docs by typed status, project id | 4 | 8 | 32/32 | 40 | 96,830 |
| Inverse status edges by source | 4 | 4 | 12/80 | 16 | 84,169 |
| Inverse status edges by target | 1 | 1 | 9/40 | 10 | 47,553 |
| Follow a link to a document on another owner | 1 | 1 | 1/4 | 2 | 16,679 |
| Reverse `near`, 16 sources for one target | 1 | 1 | 1/8 | 2 | 8,378 |

The status predicate could prune nothing once hashing scattered values across all 32 groups. In the [ordered demo](results/demo.json) it pruned 12 of 16. **Physical clustering determines when a filter is cheap.** Use relationships for exact membership, alternate keys, tags and joins. Keep typed columns for ranges and sums. A count over a common value can be cheaper from precomputed counts than from enumerating all its edges. Bulk-fetch matching docs by grouping IDs by segment.

A high-degree target such as `string:closed` can overload a single reducer. A next experiment should partition just those posting lists by `(verb, target, prefix of source ID)`, include per-page counts and bounds, and paginate against a pinned release. This keeps membership checks routable. Enumerating every neighbor still requires proportional work. Keep index verbs and typed values in reserved, collision-free namespaces. The fixture uses a reserved string convention.

### What a one-document edit costs

On the same 100-source layout, changing one status rewrote **365,706 bytes** in the two affected source files. The secondary reverse index is where incremental processing improved the result.

| Reverse index update | Records sent | Payload bytes | Packets | New Parquet bytes | Median time |
|---|---:|---:|---:|---:|---:|
| Rebuild from all outgoing edge states | 16,001 | 1,034,527 | 16 | 183,994 | 158.16 ms |
| Changes since the previous source positions | 2 | 160 | 1 | 1,430 | 41.41 ms |

The delta packet contains both changes because those two keys happened to land together. Payload bytes exclude headers and catalog writes. Times cover the reverse phase only. Tests check the prior release, delta release and rebuilt release against the IDs from document scans, including the old status disappearing. The extra row on rebuild is the removal tombstone. The delta reader merges changes in release order before hiding deletes. It rebuilds after four overlay files per partition at most, or when any producer advances by over 500 records in one interval.

### Distributed aggregation

[Mapper and reduction code](mapreduce.mjs) takes one immutable file per task. Each DO projects `count`, filters `status = open` and returns only count, sum and I/O counters. The reducer rejects missing or duplicate results and unsafe integers. Across eight files the reference answer was **2,048 records, sum 97,426**. The 100-source, four-process run read 67,022 bytes in 40 ranges. Dispatching four tasks concurrently took **11.77 ms** versus **30.88 ms** serially on the same data, using the median of three trial medians, five timed queries each after warmup. Neither path includes discovering the catalog. This is a small integer aggregate. Large joins, arbitrarily deep traversals, full history, vectors and unbounded grouping are outside the test.

## The simplest writer

[Baseline measurements](results/baseline.json) cover direct projector intake across eight namespaces, eight requests in flight, one edge per row. No source DO or second reverse index in this arm. Warm once then time three updates of every key, including one flush each round. Batches of one use 800 rows per round and the others use 8,000. The timing denominators differ from the same-namespace experiment.

| Rows per request | Processes | Distribution | Intake/s | Published/s |
|---:|---:|---|---:|---:|
| 1 | 1 | balanced | 1,823 | 1,530 |
| 100 | 1 | balanced | 16,965 | 11,114 |
| 500 | 1 | balanced | 22,560 | 14,031 |
| 100 | 4 | balanced | 59,328 | 40,174 |
| 100 | 1 | 80% one namespace | 20,096 | 13,049 |
| 100 | 4 | 80% one namespace | 19,297 | 13,452 |

Namespace hashing alone gained little on the skewed workload. Shard by stable owner **inside** a busy namespace. Keep ownership independent of the writer count through a versioned placement map. This experiment fixes placement for each run and rejects layout changes. Moving keys needs a fenced handoff, a new ownership epoch, catch-up and a catalog switch.

[Growth measurements](results/growth.json) use one writer, one namespace and one edge per doc. At 8,192 docs the literal two-file layout rewrote 2,551,303 bytes for one document edit. Eight buckets rewrote 324,882 bytes. A point read including the head fell from 54,869 to 22,195 bytes. On the next insert the two-file build hit **our own** 16,384-row cap for directed relationships and kept its old head. Eight buckets reached 32,768 docs, with an 815 ms final flush and 1,295,645 bytes for one edit. These are bounded tests, not maximum capacities. The next substantial optimization is to extend the reverse-index delta strategy to source docs and rels. Compact by bytes and read amplification in the background.

## Consistency and scope

* The owning DO handles transactions, read-your-writes, uniqueness and permission decisions. A derived snapshot can serve reads that tolerate its published source positions. It represents a vector of source prefixes. There is no atomic transaction across source DOs. An action spanning owners still needs a completion barrier for reports that count only completed work.
* [Projector](projector.mjs) accepts the projection fields from [schema v1](../../../data/docs/research/2026-12-15-scrape-recon/results/ch-r2-schema.sql). Preserve exact JSON text and a decimal-string `h` through transport. The POC trusts the supplied hash and uses a separate SHA-256 receipt over projection fields to reject conflicting redelivery. The original log retains audit fields. Compare `(gen, seq)` per key, never arrival time. Process edge deltas independently even if the doc is stale. Delete rows and explicit removed edges remain tombstones. A delete that omits its edge removals will leave links.
* Inputs require unique document IDs within a branch, including across types, because the graph uses untyped endpoint IDs. The fan-in test reserves `owner:local-id` with a colon-free owner. Real IDs need stable, unambiguous routing. Cross-owner links are tested inside a namespace. A URL to another namespace remains an opaque ref and grants no access.
* The baseline assumes each generation starts at position 1. It blocks gaps and regressed positions. The catalog compares each source with an independently supplied expected head, including the tail. A live feed must also audit hashes and schedule replay of missing prefixes, including when no new writes arrive. The distributed driver fixes generation 1. Restore corrections, branch ancestry, source migration and full recovery from lost state remain separate work.
* The projector blocks intake during each bounded namespace publish. It writes data by digest then conditionally replaces a private head. A failed commit leaves dirty state for retry. The catalog separately pins exact shard descriptors and commits both tables together. Only that final root is reader-visible in the distributed experiment. Old pins remain readable because this test retains everything. There is no garbage collection, durable scheduling service or rolling history budget.
* The [reader](reader.mjs) verifies R2 ETag, ranges and lengths. Local exports verify the digest on export and trust the local filesystem thereafter. There are per-query guards of 8 MiB, 256 ranges and 16,384 returned rows per reader by default. Fan-out can multiply these budgets. The producer and reducer are deliberately bounded. Receipt tables and source logs grow with history. None of the local endpoints implement authorization or belong on a public deployment.

## Local development

Run from `poc/mutation-parquet` with Node 22.19+ and npm. The recorded benchmarks used Node 26.9.0 on macOS arm64, Miniflare 4.20260714.0, Hyparquet 1.35.1 and hyparquet-writer 0.18.9. The harness uses temporary local state except for the demo. It needs loopback sockets. No Cloudflare credentials, ClickHouse server, Docker or remote bindings are required.

```sh
npm ci
npm test
npm run demo
npm run replay
node parity.ts
npm run fanin
npm run bench
npm run growth
```

[demo.mjs](demo.mjs) writes 4,096 synthetic records, then replays them idempotently on subsequent runs. Miniflare persists SQLite and its R2 emulator in `.local/dev`. [local.mjs](local.mjs) exports digest-named ordinary Parquet files to `.local/export` and renames the head last. A filesystem reader and a Worker using range reads return the same rows. The [recorded replay](results/demo.json) recognized all 4,096 prior mutations. A projected point hit read 33,326 bytes including the manifest and one of 16 groups. A miss outside the range read 21,741 bytes. DuckDB 1.4.3 independently read the exported files and agreed on 4,096 docs, 1,024 open, sum 48,119 and 4,096 links each way.

Use the same batch-delivery function in a future `dotdo dev` integration. Call it directly from the local source log, flush explicitly at test boundaries and expose a wait for a specific source position. Read through the Worker or open the exported files for ad hoc local SQL. Match the pinned filenames rather than globbing old releases. This folder is a standalone POC. It does not change the CLI.

[replay.mjs](replay.mjs) streams simulated NDJSON rolls from local R2, retries a bad batch, handles duplicate and late files, detects a 120-row gap and compares against a source watermark to detect a missing 20-row tail.

The original comparison with the ClickHouse experiment's generator at `3bc916c` shuffled 5,000 changes plus 500 retries. All 2,824 documents and 7,456 directed edges, including tombstones, matched that historical model. The current [TypeScript parity test](parity.ts) uses its own deterministic fixture and independent commit-order reduction. It shuffles the same number of changes and retries across five namespaces and ten owners. Every projected field matched for 3,000 documents and 7,000 directed edges. It also verified the visible rows after excluding 500 document tombstones and 2,000 directed edge removals. The fixture changed, so its counts differ from the earlier run.

### Optional sibling-checkout tests

These commands assume the local checkout layout used for this investigation. The public path needs the integrated datasets.do worktree with dependencies installed. Set `VEMI_DIR` to a built Vemi checkout to compile and run its Places Snippet as well.

```sh
export PARQUEDB_DIR="$HOME/.codex/worktrees/m3-publisher/datasets.do/parquedb"
export VEMI_DIR="$HOME/projects/vemi"
node promote.mjs
```

[promote.mjs](promote.mjs) creates a separate, allowlisted `id,json` release of public fixture IDs and names using the rebooted ParqueDB point writer. It deliberately excludes private documents, content, histories and graph indexes. The [31,090-byte bundled route](results/promote.json) served a hit in two whole-file reads totaling 78,138 bytes, an out-of-span miss in one directory read and a 503 on corruption. This is workerd with a fixture origin. A [Snippet](https://developers.cloudflare.com/rules/snippets/#limits) still has plan-specific subrequest limits and a small execution and memory budget. The general Worker reader was never put into a Snippet. [Workers for Platforms asset publication](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/configuration/static-assets/) is a separate deployment step appropriate for stable public releases. There is no evidence here of live Snippet CPU, cold-fill latency, private routing or billing.

## Evidence behind the design

Links to sibling projects refer to local working trees, including uncommitted December work.

* [Platform requirements](../../../platform/spec/database.md) allow rebuildable projections. The [December Platform draft](../../../platform/docs/architecture/stack.md) gives the open runtime a ClickHouse-free default and points to [the detailed DO design](../../../data/docs/research/2026-12-15-scrape-recon/design/digital-objects-and-clickhouse.md). This experiment extends the proposed read path to private, authorized projections of transactional data. Dataset imports still go directly to files. These are separate workloads.
* [Events research](../../../data/docs/research/2026-12-15-scrape-recon/results/events-tables.md) and [the frozen SQL](../../../data/docs/research/2026-12-15-scrape-recon/results/ch-r2-schema.sql) separate feeds. Consume the full `versions` mutation rows. The SQL `events` view exposes common fields across mutations, actions, requests and artifacts. It omits the data and relationship deltas. Native telemetry remains independent. ClickHouse can consume the same history for analytics without sitting between the DOs and the projector.
* [Earlier hosted snapshot test](../../../data/docs/research/2026-12-15-scrape-recon/results/do-snapshot.md) accepted the 792 appends/s offered and found whole-table dumps unsafe at 100k rows. It used other encodings. [Hosted feed test](../../../data/docs/research/2026-12-15-scrape-recon/results/ch-feed.md) measured 18 s median and 60 s p99 to R2 with a 10 s roll. It also found silent loss on schema mismatch. For a low-lag path, send committed batches directly and retain the log for audit and replay. For a slower path, feed [rolled R2 files](https://developers.cloudflare.com/basin-pipelines/sinks/available-sinks/r2/) through [prefix-filtered notifications](https://developers.cloudflare.com/r2/buckets/event-notifications/) to a consumer. Separate input and output prefixes to prevent loops.
* [Stack's December publisher review](../../../stack/vault/research/2026-12-16-m3.md) identifies the integrated `datasets.do` checkout combining `36ab880`, `8caa28f` and `f7629bd`. [Its write design](../../../../.codex/worktrees/m3-publisher/datasets.do/writes.md) separates durable intake, flush and release. [Stack's reader comparison](../../../stack/vault/research/2026-12-16-hyparquet.md) motivated typed columns and explicit `$eq`. [Legacy ParqueDB](../../../parquedb/src/worker/ParqueDBDO.ts) at `60dc6f7` and its [Snippet benchmark](../../../parquedb/examples/06-snippet-optimized/benchmark.ts) predate the reboot. This private POC uses the same pinned codecs as the reboot but a separate flat schema. Only the public promotion uses its actual point format.

## What would decide a hosted pilot

1. Replay real size and edge-degree distributions with synthetic values. Run 10 and 100 producers at fixed offered rates, then ramp each producer independently. Compare 1, 4 and 16 writers. Measure for at least an hour per sustained point, including background compaction. Record source commit latency separately from visible snapshot latency, plus backlog age, overloads, CPU, peak memory, SQLite bytes and rows, R2 operations and bytes. A test passes only while backlog stays bounded, all committed source positions reconcile and the product's read freshness target holds.
2. Replace the blocking per-namespace flush with a durable rotation and alarm. Keep ingesting while immutable runs upload. Put only receipts and the source vector through a fenced catalog. [Cloudflare documents a soft limit of 1,000 requests/s per object](https://developers.cloudflare.com/durable-objects/reference/faq/), [10 GB of SQLite storage per paid object](https://developers.cloudflare.com/durable-objects/platform/limits/), [a 30 s blocking timeout](https://developers.cloudflare.com/durable-objects/api/state/#blockconcurrencywhile) and [one concurrent write per second to an R2 key](https://developers.cloudflare.com/r2/platform/limits/). Batch and coalesce publication per root. The local runs do not emulate these limits.
3. Kill each stage before and after output, receipt and root changes. Test lost acknowledgments, duplicate packets, corrupted files, a permanently silent producer, writer movement, restoration and a slow reader pinned across compaction. Check tenant authorization before resolving any namespace or relation target. Test that a tenant cannot infer another tenant's membership through shared keys.
4. Compare indexed equality, high-degree paging and two-hop traversals against the owning logs and ClickHouse on identical versions. Keep large scans in ClickHouse, DuckDB or chDB. Promote a separately verified public release to Static Assets only after comparing uncached whole files with warm ranges, rollback and the incremental serving bill.
