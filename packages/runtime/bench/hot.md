# Hot-target striping and shared reverse fragments

Run in `packages/runtime` with the built sibling packages, Node 22.19+ and local loopback.

```sh
node --test bench/hot.test.ts
node bench/hot.ts --run
```

[The driver](hot.ts) builds the local Worker once and starts one fresh, in-memory Miniflare instance at a time. It publishes synthetic digest chains through `Projection` on real Miniflare R2. The screen excludes owner SQL, archive delivery and independent projectors. Only the local benchmark constructs alternative reverse roots. There is no serving flag or deployment change.

## Scope and checks

* **Host** runs the existing four-bucket `indexReverse` implementation.
* **Striped** splits the Dataset host into four files by source ID within its normal host bucket. Exact reads still fan out to the complete bucket. Writes are issued in waves of four.
* **Shared** publishes a one-bucket reverse root. Each descriptor points to the original immutable outgoing file and ETag in source order. It retains all tombstones and the same exact coverage list. The session can reuse the complete outgoing scan. A standalone incoming read loses host partition pruning, though existing safe membership hints still apply.

Build each layout on a fresh base and after source compaction. The middle cut unlinks every fourth record and deletes another quarter with explicit link removals. Leave the index behind for that cut. Restore the unlinked targets before compaction and then query the historical lagging pin again. These are rebuild candidates. Incremental stripe compaction, policy changes mid-run and growing numbers of shards remain untested.

Each ordinary hot read and six-probe [session](SESSION.md) goes through the unchanged Worker and typed client with four-way reads. Require every source in `asOf` order and the full `atLeast` roster. Compare all pins, answers and winning rows with [independent source replay](../test/oracle/history.ts). The three layouts must have identical source commits, common projection work and coverage counts. Reject a mixed unauthorized scope, a foreign archived commit and a newer source position. Historical reads must reconcile the uncovered outgoing files.

## Local measurements

Node 22.23.3, Worker SHA-256 `ceaa8059a2246baff63d59d31fe3b696cfecfe5ef6f991906f1929dcdf65bc45`. One source shard per namespace. Dense has 100 owners with 200 documents. Wide has four owners with 1,024 documents. Both start with two edges per document to Dataset and a repository. Sparse has eight single-owner scopes across two tenants with overlapping names and IDs. Two are empty, six contain four documents apiece, two documents link to Dataset and all remaining links use GitHub.

The table sums base, lag and compact. The session includes the hot probe. Its GETs and bytes are physical post-reuse charges. Standalone hot reads and historical rechecks are separate. Reverse GETs and PUT attempts include metadata. Total operations add common projection GETs and PUT attempts, reverse work and one session per cut. They exclude the harness manifest lookup used to connect publication to each reverse fixture. Each count has unit weight here and carries no dollar value.

| Workload | Index | Reverse GET / PUT | Reverse PUT bytes | Hot GET / bytes | Session GET / bytes | Total operations |
|---|---|---:|---:|---:|---:|---:|
| Dense | Host | 4 / 6 | 72,416 | 10 / 138,414 | 20 / 391,625 | 57 |
| Dense | Striped | 4 / 12 | 89,607 | 19 / 164,107 | 29 / 417,318 | 72 |
| Dense | Shared | 2 / 2 | 962 | 10 / 156,118 | 14 / 284,456 | 45 |
| Sparse | Host | 28 / 30 | 47,716 | 56 / 52,468 | 120 / 234,321 | 352 |
| Sparse | Striped | 28 / 30 | 47,716 | 56 / 52,468 | 120 / 234,321 | 352 |
| Sparse | Shared | 16 / 14 | 6,692 | 56 / 56,444 | 96 / 172,954 | 300 |
| Wide | Host | 4 / 6 | 335,693 | 10 / 304,474 | 20 / 1,495,711 | 89 |
| Wide | Striped | 4 / 12 | 350,867 | 19 / 327,721 | 29 / 1,518,958 | 104 |
| Wide | Shared | 2 / 2 | 968 | 10 / 372,956 | 14 / 995,242 | 77 |

Common projection GET / PUT attempts were 13 / 14 dense, 84 / 90 sparse and 45 / 14 wide. On the historical cut all layouts needed seven session GETs dense and wide, 48 sparse. Striping increased work whenever enough targets existed to fill multiple lanes. Sharing reduced total counted operations by 13–21%, while standalone hot reads transferred 8–22% more data. Keep the existing default. Consider sharing only for compact, small source runs with repeated outgoing and incoming scans. Benchmark independent targeted reads before introducing any threshold.

## How much of a poll can change?

[The estimator](hot-bound.ts) reads 256 consecutive event records and at most 512 matching journal positions in read-only mode. It expects 128 complete single-owner projection and cut pairs in a local [sustained trial](PROTOCOL.md). Run it against retained private W3 evidence from trial `1797524683561` using the first projection row ID in each sample.

```sh
node bench/hot-bound.ts "$EVIDENCE" 4
node bench/hot-bound.ts "$EVIDENCE" 2768
```

Hold published vectors, arrival times and poll starts fixed. For each position subtract its cut’s measured reverse phase plus the **entire** six-query interval from observed commit-to-query time, clamp at zero, then recompute nearest-rank p99. The poll service ratio divides total poll-start-to-last-response time by the remainder after removing those two stages. This deliberately overcredits an index improvement. A second sensitivity removes all poll service time. All times below are milliseconds.

| First row | Positions | Service | Reverse | Six reads | Service ratio | p99 observed | p99 free reverse and reads | p99 free service |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 4 | 262 | 27,821 | 2,060 | 3,653 | 1.258× | 2,486.27 | 2,345.46 | 1,896.88 |
| 2,768 | 256 | 17,358 | 437 | 964 | 1.088× | 1,185.13 | 1,177.28 | 990.96 |

The second sample’s incoming probes incur 543 of 1,274 session GETs. Removing all query and reverse work still improves matched p99 by just 1.007× under the fixed schedule. The one-second poll cadence leaves a large wait. Of the 17,358 ms, 14,579 ms is sync time outside the projection meter. That includes the owner, registry, checkpoint, archive and transport paths. Instrument these separately and test earlier publication with the same durability, repair and drain checks. The observed intervals are partial samples during a live campaign. Neither sensitivity predicts queue changes, billed cost or capacity at saturation.
