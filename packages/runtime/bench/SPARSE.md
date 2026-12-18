# Sparse tenant queries with one shared target

Run from `packages/runtime` in a built checkout on Node 22.19+ with loopback. The [driver](sparse.ts) accepts only `--run`. The [test](sparse.test.ts) uses a 24-write fixture. Both create fresh private temporary storage, compile one Worker, use Miniflare and clean up after closing the runner.

```sh
node --test bench/sparse.test.ts
node bench/sparse.ts --run
```

## Workload

Two tenants each have eight namespace paths, including two empty ones. The same names, IDs and URLs recur across tenants. One namespace per tenant has two owners. The others have one. A third tenant and another variant of the first tenant each have a populated two-owner space hidden from both readers. The fixture has 18 scopes, 22 owner logs and 84 writes. An operator seeds three records per populated space, updates a typed value, unlinks a target on one tenant, deletes a record, then changes links again before compaction.

One reader has the 16 visible scopes. Another has eight in reversed order across both tenants. Every request supplies all permitted scopes, explicit `asOf` commits in request order and independently obtained owner positions as `atLeast`. The Worker uses one source shard per scope and `parallelReads:4`. The client issues calls sequentially with short pauses. No requests go outside loopback.

The measured group runs the following eight probes in order.

1. Exact incoming `uses` edges to `https://schema.org.ai/Dataset`.
2. The common `Entry/anchor` point.
3. Numeric `tier = 1`.
4. String `tier = "1"`.
5. Outgoing `uses` edges for `anchor`.
6. Base path match including `Dataset/child` and excluding `Datasets`.
7. Domain match including all three URLs.
8. The `retired` point including tombstones.

Six complete document and graph scans with and without tombstones run as a separate comparison. Each group runs once as ordinary authorized client queries and once in its own pinned session. No session shares a cache with another group. For every answer, the [independent verifier](../test/oracle/shadow.ts) compares the entire vector and every winning row with [replayed SQLite histories](../test/oracle/history.ts). The driver also checks pin order, identical response rows, session logical versus independent reads and bytes, and the sum of per-answer physical charges. The [archive audit](../test/oracle/archive.ts) checks actual NDJSON against each cut.

## Recorded local run

Node 22.23.3, primitives revision `369601e`, Worker SHA-256 `0b19ebe7f5d5bba04f0f70ea66ab1d463e65231f97b94df18c353fbd63937bb7`, driver SHA-256 `5afd7b21ef94e49e14608ec871c0ac81bd8923480c1492a3d2ffcd5db01884f4`. All 84 versions were verified across 50 files with zero duplicate deliveries. The two readers rejected all 17 negative checks, including mixed grants, foreign archived commits and newer positions than the requested cut.

The first observation uses a lagging reverse index. Next the driver publishes a compacted cut and restarts workerd over the same disk. It reads the compacted state and revisits the original and lagging cuts. The old reverse coverage no longer fits the populated scopes, so those reads use the matching outgoing manifests. The last column gives files still to reconcile for the exact incoming probe.

| Stage | Scopes | Separate GETs | Session GETs | Separate bytes | Session bytes | Exact links | Pending files |
|---|---:|---:|---:|---:|---:|---:|---:|
| Lag | 16 | 368 | 92 | 728,744 | 195,471 | 18 | 12 |
| Lag | 8 | 184 | 46 | 367,110 | 98,169 | 9 | 6 |
| Compact | 16 | 272 | 68 | 425,855 | 125,212 | 18 | 0 |
| Compact | 8 | 136 | 34 | 215,710 | 63,108 | 9 | 0 |
| Original | 16 | 400 | 72 | 550,712 | 107,593 | 36 | 12 |
| Original | 8 | 200 | 36 | 280,234 | 54,440 | 18 | 6 |
| Old lag | 16 | 496 | 96 | 859,848 | 178,885 | 18 | 24 |
| Old lag | 8 | 248 | 48 | 434,966 | 90,125 | 9 | 12 |
| **Targeted total** | | **2,304** | **492** | **3,863,179** | **913,003** | | |

Session reuse reduced measured GETs by **4.68×** and bytes by **4.23×** for 64 targeted answers. Metadata accounted for 1,424,216 separate bytes and 203,512 grouped bytes. The separate six-scan verification workload used 1,704 GETs and 2,864,434 bytes across the eight observations. Grouping those scans used 492 GETs and 913,003 bytes. Both grouped workloads touched the same small files.

These are serving counters from the public query responses. Repeated small fragments favor reuse. A doubled grant still doubled session GETs. The run leaves billed usage, large-object behavior, CPU, latency and sustained capacity unresolved. It excludes publication, recovery, archive verification and HTTP framing from query byte counts.
