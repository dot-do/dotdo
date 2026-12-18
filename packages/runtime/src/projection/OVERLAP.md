# Overlapping publication

`new Projection(bucket,{overlap:true})` enables bounded concurrent work inside one publication. The default is serial. The protocol and storage layout are unchanged. With the same input, source layout and summary settings, both paths produce identical manifests, pins and reads. Switching back needs no data migration.

1. After validating the source vector and input chain, the coordinator starts the receipt proof, archival of the **previously visible** root, optional reverse metadata lookup and partition work together. The partition job digest includes the optional mode. Always deploy coordinator and projector code together.
2. Each small source shard can load old docs and old relations concurrently. Ownership checks and delete validation still precede new fragment writes. A forced or automatic fold can reuse the old rows only when it loaded the complete shard. An ID-filtered validation read never becomes a compaction base. Doc and relationship uploads use separate immutable keys. Each fold reads at most four files per wave and applies results in manifest order.
3. The coordinator verifies every descriptor and checks the actual SHA-256, size and ETag for each new fragment. A single lane may overlap four checksum lookups. Larger pools retain one lookup at a time per lane. The source head cannot switch until this barrier, the proof and prior archive succeed.
4. The source head switch can overlap reverse file preparation. The reverse head switch still requires a successful source CAS. The reverse ETag can become stale while the source head advances. A losing reverse CAS fails the invocation. Retry the same source cut. Before repair, queries must reconcile uncovered outgoing changes or fall back to the full pinned outgoing set. A missing required file fails the read.
5. Every parallel group drains dispatched work on failure. An interrupted attempt can leave extra immutable files. They are never exposed as historical roots. Do not delete them without checking all reachable manifests.

The dual fold requires at most 1,024 input rows, 4,096 link changes, 2 MiB serialized changes, and 8,192 rows and 2 MiB of old fragments in the shard. Larger shards use sequential validation and append. Reverse writes can overlap in groups of four for up to 4,096 changed edges and 262,144 combined reference, ID and verb code units when no reverse shard needs compaction. These limits bound fanout and compressed file size. Decompressed memory and provider concurrency still require independent measurement.

`barrierMs` includes overlapping proof, archive, reverse metadata lookup and partition work. `commitMs` spans the source switch and any overlapping reverse preparation. `reverseMs` then includes the reverse CAS. A replay with no new source head charges the full reverse operation to `reverseMs`. Add elapsed phases once. Individual partition time overlaps this total. Failed uploads and CAS attempts still count.

## Local measurement

From `packages/runtime` with Node 22.23.3, loopback enabled and linked packages built, run

```sh
npm run typecheck
npm run build
DOTDO_PUBLICATION_RTT=25 node --test --test-concurrency=1 test/projection/{overlap,distributed}.test.ts
```

The [Worker fixture](../../test/projection/overlap-worker.ts) runs the production coordinator and one partition function in the same local workerd invocation. A memory bucket groups concurrent requests into waves and delays each wave by 25 ms. It enforces ETags, checksums and conditional writes. This models object-store dependency depth. It excludes network, separate object RPC scheduling, HTTP, mutation delivery, query latency and billing. The [real binding tests](../../test/projection/distributed.test.ts) use Miniflare R2 and private Durable Object RPC separately. Timing never affects the pass condition.

[Three pairs](../../test/projection/overlap-results.json) alternated control first, candidate first, then control first. Each arm used a fresh bucket, one source shard, four reverse buckets, read width four and five successive cuts. Every cut matched on positions, visible and removed relationships, exact type predicates, point reads and historical answers. The [tests](../../test/projection/overlap.test.ts) separately interrupt proof, archive, upload, checksum, source CAS and reverse CAS and verify recovery.

| Cut | Serial waves | Overlap waves | Serial median ms | Overlap median ms |
|---|---:|---:|---:|---:|
| Insert | 12 | 6 | 310 | 157 |
| Edit with deferred reverse | 10 | 5 | 260 | 129 |
| Reverse catch-up | 17 | 7 | 439 | 182 |
| Delete with compaction | 27 | 8 | 698 | 209 |
| New generation | 16 | 7 | 415 | 181 |
| Whole sequence | 82 | 33 | 2,119 | 858 |

The median measured publication phase improved 2.47×. Physical storage operations decreased from 82 to 75, GETs from 37 to 30, and read bytes from 64,296 to 48,583. The largest simulated wave issued nine operations across the coordinator and projector. A real provider may queue them. A hosted, matched trial with verified sink delivery and reads is needed for any end-to-end claim.
