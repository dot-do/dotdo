# Performance and cost experiments

December 17, 2026 · Semantics.dev · 22 hosted bursts · 165,000 synthetic mutations

**Choose C for the current direct path.** Run several independent senders, overlap the two immutable Parquet uploads, and read outgoing partitions concurrently in the reverse builder. For the same 100 sources, 5,000 mutations and four writers, median throughput through reverse publication rose from **1,174 to 2,564 mutations/s**. Moving the same reduction into an extra DO did not improve the median. Hold the inline optimization for a narrower use case.

[Verified scores](results/score.json) · [First deployment](hosted/tune-1797513939500.json) · [Second deployment](hosted/inline-1797514145419.json) · [Sorting](sort/OWNERS.md) · [Transport comparison](transport/README.md) · [Cost scenarios](results/sweep.json)

## What the Cloudflare runs show

Wall time starts on the client before the first source request and stops after the final response confirming the reverse root. It includes generation, source log writes, projection, sorting, compression, R2 writes and reverse publication. Each scenario separately reads back every document, outgoing relationship and incoming relationship, including checks of membership, owner sequence and content. Verification and initialization are outside the timer.

| Variant | Sources × rows | Intake ms | Publish ms | Reverse ms | Client total ms | Mutations/s, median (range) | R2 GETs |
|---|---:|---:|---:|---:|---:|---:|---:|
| A · one caller | 100 × 50 | 1,264 | 1,018 | 1,834 | 4,258 | 1,174 (1,153–1,310) | 33 |
| B · ten callers | 100 × 50 | 334 | 878 | 1,702 | 3,067 | 1,630 (1,561–1,708) | 33 |
| C · B plus concurrent I/O and small-file reads | 100 × 50 | 311 | 765 | 659 | 1,950 | 2,564 (2,477–2,636) | 13 |
| D · C with a DO reducer | 100 × 50 | 300 | 768 | 926 | 2,079 | 2,405 (2,339–2,702) | 13 |
| E · D with fewer, fuller batches | 10 × 500 | 321 | 668 | 781 | 1,839 | 2,720 (2,622–2,826) | 13 |
| F · D with three times the input | 100 × 150 | 361 | 872 | 844 | 2,126 | 7,056 (one trial) | 13 |
| G · repeat F in second deployment | 100 × 150 | 332 | 1,092 | 1,065 | 2,532 | 5,924 (4,404–6,750) | 13 |
| H · G with inline commit receipts | 100 × 150 | 306 | 952 | 1,032 | 2,346 | 6,393 (6,291–7,768) | 5 |

Each column is a separate median. Client intake includes network overhead. The publish and reverse timers run in the Worker and exclude the HTTP round trip for the commit. A–F entered through CMH and G–H through ORD. Trials were interleaved within deployments. Each layout ran three times except F. F and G use the same algorithm. Their spread shows why one burst cannot establish capacity.

All trials used warmed source and writer DOs, new data in disjoint namespaces, four packed writers, one bucket per table per writer and one common target `https://schema.org.ai/Dataset`. A used at most eight source requests in one Worker invocation. B–D used ten concurrent client requests with up to eight sources per invocation. Each source had one batch outstanding. Cloudflare [documents six simultaneous outgoing connections per request](https://developers.cloudflare.com/durable-objects/platform/limits/). Parallel clients and I/O scheduling affect measured throughput. These are controlled bursts, not an open-loop test of continuous ingestion. No conclusion about permanent placement follows from ingress location.

The [previous single-caller test](hosted/README.md) measured warm-up differently and reported through source publication, with a separate sync. The new score includes reverse publication. Four physical namespaces on real R2 exercise the throughput path. The [single logical namespace catalog](BASELINE.md#same-namespace-under-load) remains a separate local test.

### Where the time went

* A → B exposed the load generator. The same number of source batches and SQLite writes finished intake in 334 ms instead of 1,264 ms. This is the case for testing with many independently active producers.
* B → C overlapped the two immutable uploads per writer and read up to four source scopes concurrently. One query for a small complete Parquet file can replace a footer and several row group reads. Reverse GETs fell from 29 to 9, plus four source head checks. The [packed writer](packed-projector.mjs) waits for both uploads before the conditional head write. The [reverse builder](reverse.mjs) preserves base and delta order inside each scope, then conditionally publishes after all scopes succeed.
* C → D compares the same reducer in the existing Worker and a separate DO. The latter adds a request and a network hop. Use a DO where coordinating state, retries or CPU justifies it. E changes both producer count and batch size. It used 28 projector SQL writes versus D's 208 per 5,000 mutations. Source SQL, request costs, duration and retirement are separate.
* G → H embeds the newly committed source heads and outgoing Parquet up to 64 KiB per writer. [Receipt verification](hosted/receipt.mjs) checks scope, digest, ETag and ranges. Existing roots and missing attachments fall back to storage. H saved eight GETs but added about 242 KB of JSON and base64 per hop via the Worker. The reverse time difference was 33 ms at the median, within the spread. Keep this option experimental.
* The G and H hot-target **read** comparison happens after publication. At the ordinary 64 KiB coalescing threshold the whole 15,000-link answer needed 60 ranges, with median lookup 1,418 ms. Raising the threshold to 256 KiB for this dense query gave one range and 627 ms. That still requires reading four source heads and a reverse head. A sparse miss may transfer far more data with whole-file reads. Retain pruning and the byte cap for selective queries.

Every run wrote 14 R2 objects including heads. Each deployment rejected a missing bearer and verified cleanup. The first removed 224 objects and the second 84, along with their Workers, DO classes and buckets. Publication GET counts exclude verification. The cost column in the JSON score includes only projector SQL writes and R2 operations at prorated marginal rates. It is useful for comparing variants with matched input and excludes the rest of the system.

## CPU, waiting and the bill

[DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) meters active wall time at an allocated 128 MB per object, shared among overlapping requests to that same object. Idle time eligible for hibernation is excluded. Smaller live buffers help reliability and garbage collection. They do not reduce the allocated memory charge. DO requests, SQLite reads, writes and storage, and R2 operations remain separate. [DO CPU limits](https://developers.cloudflare.com/durable-objects/platform/limits/) still apply, with 30 seconds per request by default and a configurable maximum of five minutes.

[Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) meters requests and CPU time and has no additional bandwidth fee. [R2](https://developers.cloudflare.com/r2/pricing/) charges for operations and storage and has bandwidth limits. Bytes still cost time, serialization and memory.

The marginal compute estimates below assume a million jobs beyond allowances.

| Placement | Approximate USD per million jobs |
|---|---:|
| Additional work in an already invoked Worker | 0.02 × CPU ms per job |
| Extra call to one DO | 0.15 + 0.0016 × additional active wall ms per job |
| One fully active DO for 30 days | $4.15 per object per month, prorated |

At 100 ms CPU and 100 ms incremental wall time, that is $2 in the Worker versus $0.31 in a DO. At 10 ms CPU and 1,000 ms wall time the comparison is $0.20 versus $1.75. The threshold for an extra DO call is about `7.5 + 0.08 × incremental wall ms` of Worker CPU. These are analytical examples. Actual bills include allowances, rounded units, additional RPCs and storage. The benchmark measures wall time, not isolated CPU.

This argues for sorting and compression beside data already in an active DO. Do network waits in a Worker where possible. The [original Semantics K2 experiments](transport/README.md#verified-k2-delivery) measured why `waitUntil` in a DO still incurs duration. If a stateless Worker sends after commit, retain the durable source outbox, advance its cursor only on acceptance and reconcile against the downstream watermark. A background promise alone provides no delivery guarantee.

### Monthly cost search

The [sweep](results/sweep.json) keeps owner count, rate, publication cadence and recovery window fixed within each comparison. It tries 50, 100 and 500 changes per batch, with 100, 200 and 500 changes/s per writer. It rejects modeled writers above the 10 GB SQLite cap. The table assumes even traffic, one existing edge per update, 10-second publication, owners each changing 100 records/s, otherwise unused included allowances and active objects for the full month. It uses the [original cost model](COSTS.md), including retirement writes, general range estimates and a Worker reverse pass. It does not price a sustained hosted run.

| Updates/s | Owners | Reference, 100 per batch and 24h hot | Best 24h hot, 500 per batch | Best 4h hot, 500 per batch |
|---:|---:|---:|---:|---:|
| 1,000 | 10 | $350 | $228 | $92 |
| 10,000 | 100 | $3,949 | $2,570 | $1,217 |
| 100,000 | 1,000 | $40,268 | $26,484 | $12,856 |
| 1,000,000 | 10,000 | $403,338 | $265,505 | $129,283 |

The 24-hour winner keeps 100 updates/s per writer. Four hours allows modeling 500/s per writer at 5.76 GB in the inbox, before database overhead. Shortening the recovery window changes the product guarantee. The prototype never retires logs. **Do not adopt either steady-state estimate until replay, archival, conflict detection and safe pruning are implemented.** The higher-volume rows also need multiple index roots and capacity planning.

At 1,000 updates/s across 100 owners, each source can fill only 100 changes in 10 seconds. The model still costs $725/month at a 24-hour window. Publishing every second drops effective batch size to ten and raises that to $3,099. Increasing the batch cap alone cannot help sparse owners. Track age of the oldest pending mutation, flush on time or size, and measure active time instead of assuming 100% occupancy.

## Streaming, sorting and Snippets

[Owner-ordered streaming](sort/OWNERS.md) was the best memory tradeoff. On the Mac Studio with 20,000 shuffled mutations, a single writer read one unordered page per owner in prefix order, sorted it, emitted bounded Snappy Parquet segments, and kept at most 200 input rows live. Total tracked row slots fell from 22,034 to 2,234, with no scratch writes. Elapsed time was 244 ms, versus 249 ms for the whole-input approach in a separate run. Four page-sorting writers took 74 ms. Asking 100 source DOs to sort and send their pages took 95 ms with four writers. All ordered segment hashes and full readback matched.

That path requires disjoint ordered owner ranges and an immutable cut. It excludes staging. Larger owners need an ordered source index or a merge of overlapping runs. Target-sorted incoming edges can cross all owners and need another partitioning step. The [external merge](sort/README.md) handles mixed inputs at the cost of roughly twice the elapsed time and 3.95× logical I/O for one writer. Row counters do not include the encoder, temporary JSON, SQLite or runtime allocations. These streaming tests are separate from the live packed writer, which still materializes bounded partitions.

The [Enterprise lab](../../../sb-pocs/poc/results/snippet-enterprise.md) supports the observation that workers.do tolerated much higher runtime limits than documented. It also found a hard raw package boundary at 32,768 bytes. Our [748-byte Snippet candidate](sort/keys.mjs) sorted 5,000 keys across 40 bounded pages in local workerd. The caller still needs to merge pages. The encoder alone was 64,603 bytes minified. Use Snippets for small public result pages and prebuilt indexes. Keep private CDC and compression in DOs or Workers. The [published limits](https://developers.cloudflare.com/rules/snippets/#limits) remain 5 ms, 2 MB, 32 KB and five Enterprise subrequests. No live Snippet rule was changed.

## Which transport to use

**Keep the direct outbox for fresh reads.** Use a separate Pipelines stream for mutation history and evaluate K2 for short-lived subscriptions where the backlog fits. In the [matched binding tests](transport/README.md#matched-producer-test), one stream with four outstanding 500-row sends accepted 3,602 rows/s through Pipelines and 2,854 through K2. Spreading the same concurrency over four streams failed to improve either result. Each bulk run had just ten sends. The projection tests above use a different data path and include the reverse commit.

The [K2 HTTP readback](transport/README.md#verified-k2-delivery) verified 20,000 records. Median send-to-read time ranged from 0.94 to 1.86 s. The prior mutation-only Pipeline test measured a median 16.04 s to the R2 file timestamp. The fresh Pipelines trials lacked a private sink credential, so there is no matched comparison through delivery. At 700 bytes per record the [K2 account retention cap](transport/README.md#capacity-and-economics) limits sustained input to about 3,968 rows/s even with minimum retention and no other traffic. Adding streams cannot change that bound.

## Reproduce and continue

Run locally from this folder with Node 22.19+ and dependencies installed.

```sh
npm test
npm run tune
node hosted/score.mjs
node cost.mjs --sweep
node transport/economics.mjs
node sort/owners.mjs
```

[Local controls](results/tune-local.json) and [inline controls](results/inline-local.json) use simulated R2. `node hosted/score.mjs` validates the recorded hosted trials, including cleanup. Pass two filenames relative to `hosted/` to score another pair. The guarded `--semantics --tune` and `--semantics --inline` options on [hosted/run.mjs](hosted/run.mjs) deploy temporary resources and require authorization. The [K2 and Pipeline comparison](transport/README.md) has separate drivers.

For each next candidate, hold the source workload and freshness requirement fixed. Accept a result only after byte and membership validation, no gaps or missing deletions, and cleanup. Compare median and tail latency, oldest backlog age, full published mutations/s and marginal cost per million correct mutations. Do not rank a faster result achieved by removing the reverse index or ignoring readback failures.

1. Run repeated updates to the same four data partitions through one logical namespace catalog. Keep accepting into the next inbox while uploading the sealed prefix. Exercise compaction, a hot target and interrupted publication. Increase input only while lag stays bounded. The current harness uses an intake barrier and fresh heads.
2. Replace the materialized owner maps with ordered page iteration, including tests of a single owner exceeding one page. Stripe a high-degree target by source hash and merge only the required result pages.
3. Compare direct delivery with K2 and a private Pipeline sink all the way to the same pinned Parquet query. Measure source commit latency, publish and index lag, idle billing and replica recovery. Current K2 and Pipeline tests end at different stages.
