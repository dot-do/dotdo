# What does a fork write?

Run `node branches/bench.mjs` from `poc/mutation-parquet`. The [recorded run](bench.json) captured one immutable 4,096-document base with 4,096 outgoing edges and no reverse index. Four buckets produced eight Parquet files totaling 1,344,247 bytes. Both paths started from that same base.

| 50 variants | GETs | PUTs | New object bytes | Local p50 per variant | Local p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| History.fork | 50 | 50 | 7,300 | 11.91 ms | 13.46 ms |
| Physical Parquet copies | 400 | 400 | 67,212,350 | 152.05 ms | 183.34 ms |

Each fork read one 120-byte commit and conditionally wrote a 146-byte ref. **Zero Parquet writes** appeared in the fork trace. The control read each file and wrote it to a fresh key with matching ETag, excluding any new manifest, re-encoding or branch rewrite. It measures the cost of duplicating the payload. It does not create queryable branches.

The [benchmark](bench.mjs) alternates which path goes first. All calls run serially in one persistent Miniflare instance. Base creation, capture, inventory checks, edits and restart are outside timed intervals. The check lists the remaining Parquet objects and compares them to the original pin after excluding the control prefix. It then edits the same document and relationship differently in two variants. After restart it verifies all 50 refs, the original pin, both edited points, an untouched variant and fallback to the base.

The control wrote **9,207×** as many incremental bytes and made **8×** as many GETs and PUTs. This depends on file count, fixture compression, namespace and branch label length. At [R2 Standard list rates](https://developers.cloudflare.com/r2/pricing/), a million such creations would use $4.86 in GET and PUT operations for refs versus $38.88 for this copy loop, before free allowances, rounding, storage, compute and reads after creation. Actual server-side copying or parallelism would change the operation or latency comparison. Miniflare timings include local RPC and filesystem overhead. They cannot predict hosted latency.

Forks still retain the base and history until all reachable refs and retention windows allow collection. Each edit adds an overlay and metadata. Reads of untouched points can cross multiple overlays, so compaction and safe reclamation matter more as the variants age.
