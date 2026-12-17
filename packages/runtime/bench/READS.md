# Private Parquet read experiment

The bounded reader reduced a full 8,192-document scan from 34 bucket GETs to 2. **It missed the 10× target on the six-query mix.** At 100 owners, all 16 source shards contained a match for the common typed predicate. Request count was unchanged and read bytes rose by 2.0%. The best measured result for that mix came from starting the small fixture with a single source shard.

## Reproduce

Run from `packages/runtime` with Node 22.19+ and loopback access. The tests print the meter records, use local Miniflare R2 and verify exact rows, digests, pins and budgets. They make no hosted calls.

```sh
node --test test/projection/parallel.test.ts
node --test test/projection/{distributed,projection,targets,proofs}.test.ts test/oracle/shadow.test.ts
npm run typecheck
```

The control is `new Projection(bucket)` or `{parallelReads:1}`. The candidate accepts `{parallelReads:4}` or `{parallelReads:8}`. Set it on the reader for coalescing and parallelism. Set it on the publisher too for optional fragment summaries. Switching back to 1 reads both formats. Only the initial publication sets the source shard count.

The reader pins every granted scope before collecting results. For large unfiltered fragments, one ETag-conditional request covers contiguous data and footer bytes after the four-byte Parquet header. A key or verb filter loads the verified footer first, skips row groups using the locked Hyparquet planner and joins only touching or overlapping ranges. Files in a batch total at most 4 MiB and 32,768 input rows, except that a larger single fragment runs alone. Each file issues one range request at a time. Every batch drains before returning an error. Results fold in manifest order, including later tombstones. The original 900-read and 32 MiB limits still apply to the whole query.

The coordinator derives 128-bit Bloom filters from authenticated changes for source fragments with at most 32 changed versions per shard. A projector cannot submit a new filter. Compaction unions prior bits, so overwritten values can cost an extra read. Missing summaries require scanning. ID, type, verb and normalized target are immutable parts of the corresponding keys. A mutable equality predicate can skip only the prefix of a shard before its first possible match. Every subsequent relevant update and deletion must compete before equality is tested. The reverse index still has to prove its per-shard coverage before any source file can be treated as covered.

## Local measurements

GETs include manifest and reverse-head lookups. A wrapper independently counted bucket GETs and bytes. Rows came from the same immutable Parquet files for each isolated query pair. No latency, throughput or invoice ratio follows from these request counts.

| Query over 8,192 rows, 32 groups | Control GETs | Width 4 GETs | Bytes in either arm |
|---|---:|---:|---:|
| All documents | 34 | 2 | 1,504,993 |
| All outgoing links | 34 | 2 | 667,721 |
| Shared incoming URL | 35 | 3 | 668,213 |
| Same URL and verb | 35 | 4 | 668,213 |
| Point | 3 | 3 | 96,659 |

On 16 source shards with four successive cuts, the selective equality probe found one result in 2 GETs versus 65. A normalized target with 48 deferred fragments and one unlink returned 15 live links in 4 GETs versus 51. This measured sparse changes to a shared target. A query that matches all pending fragments cannot prune them.

The next fixture uses the [driver](driver.ts) key distribution, 384-byte content, alternating numeric and string tiers, two shared targets and all six probes. It emits deterministic sealed versions, one cut per create, update, unlink, relink and delete phase. Reverse maintenance stops at the third cut. Source compaction runs at the fourth. The harness runs the single partition worker locally, checks each complete reply against the independent history model and sums the 30 reads per arm. PUT bytes count attempted projection writes from both coordinator and partition worker. They exclude owner, transport and retention costs.

| Owners | Width | Source shards | GETs | Ranges | Query bytes | PUT bytes | Peak concurrent GETs |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | 1 | 16 | 175 | 135 | 417,781 | 131,978 | 1 |
| 1 | 8 | 16 | 157 | 117 | 391,620 | 136,675 | 8 |
| 1 | 8 | 1 | 94 | 54 | 205,372 | 59,745 | 4 |
| 10 | 1 | 16 | 445 | 405 | 1,376,969 | 449,088 | 1 |
| 10 | 8 | 16 | 382 | 342 | 1,281,972 | 465,861 | 8 |
| 10 | 8 | 1 | 94 | 54 | 381,843 | 116,215 | 4 |
| 100 | 1 | 16 | 499 | 459 | 3,301,831 | 1,145,032 | 1 |
| 100 | 8 | 16 | 499 | 459 | 3,369,259 | 1,164,703 | 8 |
| 100 | 8 | 1 | 94 | 54 | 2,271,765 | 724,414 | 4 |

The first 256-bit filter trial also used 499 GETs at 100 owners and transferred 3,418,285 bytes. Reducing the filter to 128 bits removed part of that overhead. Keep this reader optional pending matched hosted measurements.

The one-shard arm changes topology separately. It requires a single projector, a fresh head, and enough room under the partition and job limits. Here it cut 499 GETs to 94, or 5.31×. Under the current independent cold-query protocol each of the 30 probes reads a manifest, ten incoming queries also read reverse heads, and 26 nonempty answers require at least one data GET each. The resulting floor of 66 GETs caps the improvement at 7.56× on this 100-owner mix. To test a larger reduction, measure sharing verified files across a single authorized multi-query request. Preserve independent answer checks and explicitly account for shared bytes, memory and changed request semantics.
