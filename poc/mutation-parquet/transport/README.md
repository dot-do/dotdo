# K2 and Pipelines for mutation delivery

December 17, 2026 · Semantics.dev · synthetic events

**Follow-up** · The [larger sweep](climb.md) reached 7,216 rows/s through producer acceptance. The [private sink comparison](notice.md) used three parallel Worker requests and recovered 96,000 changes, split evenly across full rows and immutable references. Its one shared sink file establishes delivery but gives no independent per-mode freshness distribution. The earlier tests below compare K2 and Pipelines at smaller batch sizes.

**Use the direct outbox for fresh Parquet projections. Keep Pipelines as the archive candidate and K2 for bounded replay and fan-out.** At four concurrent sends to one stream, increasing batch size from 100 to 500 rows raised producer throughput 4.6× on Pipelines and 4.2× on K2. Four streams delivered no convincing improvement at fixed concurrency. The largest measured rate was 2.52 MB/s of uncompressed JSON. These 5,000-row bursts cannot distinguish the platforms' ingestion ceilings.

## Verified K2 delivery

Using an existing scoped Semantics.dev token from the earlier sb-pocs work, the HTTP tests produced 20,000 records across [100-row sends](k2-1797514437512.json) and [500-row sends](k2-1797514637612.json). All records matched the expected bytes and in-stream sequence. The driver acknowledged 120 complete leases, checked for unexpected tails and removed all ten temporary subscriptions and streams. Each stream had one sequential producer and one overlapping poller. Increasing stream count here also increases concurrency.

| Rows per send / streams | Produced / acknowledged per second | Send to verified client receipt p50 / p95 | Server receipt to client p50 / p95 | Ack RPC p50 | Total through last ack |
|---:|---:|---:|---:|---:|---:|
| 100 / 1 | 147 / 145 | 940 / 2,099 ms | 625 / 1,187 ms | 82 ms | 34.461 s |
| 100 / 4 | 587 / 561 | 1,225 / 1,857 ms | 779 / 1,188 ms | 104 ms | 8.914 s |
| 500 / 1 | 552 / 523 | 1,464 / 2,236 ms | 714 / 883 ms | 93 ms | 9.569 s |
| 500 / 4 | 1,393 / 1,151 | 1,858 / 2,514 ms | 972 / 1,143 ms | 169 ms | 4.345 s |

The larger sends finished the workload sooner but increased the median wait per record. The four-stream trial gained 590 acknowledged rows/s at the cost of 633 ms more median latency, even before allowing time to fill a batch. Records in one send share a timestamp. Each bulk trial represents only ten sends.

Each 5,000-row trial originated on the Mac over authenticated HTTP. Send-to-read starts before generating a batch and stops when the polling client receives the response. The driver checks the contents before ack. Server-to-client times use two clocks. Read timing includes poll scheduling, transport and any backlog. The test driver only polls for records after the associated producer response. It does not materialize Parquet. The separately measured Pipeline sink numbers below end at the file timestamp. Treat them as two different milestones.

The [October sync POC](../../../../sb-worktrees/k2-bench/poc/results/k2-sync.md) measured incremental DO usage per trickle commit at 0.0640 GB-s awaiting K2 inline, 0.0716 GB-s with `waitUntil` and 0.0020 GB-s when the Worker handled the send. The [November materializer POC](../../../../sb-worktrees/k2-bench/poc/results/k2-materialize.md) measured write-to-apply p50 / p99 of 1.6 / 2.6 s for its view DO and 2.6 / 3.5 s for whole-object R2 at trickle. Its heavier 50,000-commit workloads reached 16–30 seconds median, with observed tails up to 71 seconds. It also documented a reconciler resending unconfirmed data until the shared storage limit blocked unrelated writes. Bound retry age, audit a downstream watermark, and have a circuit breaker for a stopped consumer.

## Matched producer test

[One shared generator](k2-fixture.mjs) created 5,000 records per trial, each containing 700 uncompressed JSON bytes. Fifty sends of 100 records carry one synthetic owner per send. Ten sends of 500 carry five owners each. Worker wall time includes generation, conversion to each binding's payload format and waiting for producer responses. Each trial ran inside a single temporary Worker invocation. No projection, batch accumulation delay or durable consumer acknowledgement is included. There was one successful observation per configuration. The p99 is the maximum by nearest rank at both sample sizes.

| Batch rows / streams / concurrent sends | Pipelines rows/s | K2 rows/s | Pipelines batch p50 / p99 ms | K2 batch p50 / p99 ms |
|---|---:|---:|---:|---:|
| 100 / 1 / 1 | 193 | 185 | 501 / 1,453 | 503 / 1,698 |
| 100 / 1 / 4 | 786 | 677 | 498 / 602 | 497 / 1,024 |
| 100 / 4 / 4 | 700 | 662 | 495 / 1,307 | 492 / 1,601 |
| 500 / 1 / 1 | 872 | 867 | 502 / 1,323 | 492 / 1,208 |
| 500 / 1 / 4 | 3,602 | 2,854 | 410 / 978 | 532 / 788 |
| 500 / 4 / 4 | 2,338 | 2,412 | 482 / 1,291 | 508 / 1,287 |

[Pipeline binding](pipeline-binding.json) · [K2 single stream](k2-1797513962718.json) · [K2 four streams](k2-1797514064184.json) · [Pipeline bulk](pipeline-binding-bulk.json) · [K2 bulk](k2-1797514679003.json)

All matched trials entered via CMH except the 100-row four-stream K2 rerun via ORD. The first attempt at that route returned HTTP 404. The controller kept the completed trials and cleaned up before the isolated rerun. In both bulk tests the single stream had already received the serial load, while three of four streams were fresh in the final trial. The four lanes split ten sends 3/3/2/2. Warm-up and lane imbalance could affect the ranking.

Workers required an expiring bearer, rejected anonymous calls and sent to streams with HTTP input disabled. Across binding trials, HTTP tests and permission probes the receipts confirm removal of 24 temporary K2 streams, nine Pipelines streams and five transport Workers. Existing resources and grants were left alone.

**Producer success leaves delivery unproven.** Cloudflare [documents](https://developers.cloudflare.com/basin-pipelines/streams/writing-to-streams/#schema-validation) that schema-invalid events can receive a success response yet be dropped. The [fresh Pipeline test](pipeline.md) had no sink because the isolated run lacked an R2 key pair. The [earlier Semantics delivery test](pipeline-history.json) with a 10-second roll observed 16.04 s median and 26.04 s p99 from mutation timestamp to R2 file time for 2,400 mutations. The mixed stream at 210 rows/s measured 17.98 s and 59.98 s respectively. The [10-second minimum interval](https://developers.cloudflare.com/basin-pipelines/sinks/available-sinks/r2/) is a rolling policy. Downstream discovery and projection add time.

With the original Wrangler login, K2 configuration succeeded. The [subscription probe](k2-1797513742345.json) and [authenticated HTTP producer probe](k2-1797513783575.json) received 403 / 10210. A [Worker binding](https://developers.cloudflare.com/k2/features/produce/) can produce independently. The [consumer API](https://developers.cloudflare.com/k2/features/consume/) requires K2 Consume permission. The separate [successful HTTP driver](k2.mjs) used the existing scoped token for both configuration and data. No credentials are included in the receipts. The offline tests cover failure and cleanup paths.

## Capacity and economics

At 700 bytes per record, the [Pipelines ingress limit](https://developers.cloudflare.com/basin-pipelines/platform/limits/) of 1 GB/s per stream translates to about 1.43M records/s before wire overhead. The [K2 limits](https://developers.cloudflare.com/k2/platform/limits/) are 30 MB/s produced per stream, 20 streams and a 10 GB retained-data cap across the beta account. One stream gives a theoretical 42,857 records/s. Four give 171,428/s but would fill an empty account in roughly 83 seconds at full rate. Both products specify 5 MB per produce request. Leave room for framing and encoding.

The beta storage allowance is more restrictive for sustained use. With otherwise empty storage, one hour of retention fits roughly 3,968 records/s, one day 165/s and the seven-day default 23/s. These are arithmetic bounds. Leave headroom for other streams, overhead and [background expiry](https://developers.cloudflare.com/k2/configuration/). At 10,000/s even minimum retention would require 25.2 GB. Spreading those records across streams in the same account does not expand the allowance.

[Pipeline pricing](https://developers.cloudflare.com/basin/platform/pricing/) includes 50 GB of SQL transforms and 50 GB of combined sink delivery per month, with free ingress. Model one pass-through query and equal uncompressed input and output. Beyond allowances, JSON is $0.07/GB and Parquet $0.10/GB total. [K2 pricing](https://developers.cloudflare.com/k2/platform/pricing/) is **unbilled in public beta**. Published prospective rates are $0.04/GB produced, $0.04/GB consumed and $0.02/GB-month retained. Four producer streams moving the same volume cost the same at those rates. Four subscriptions each reading every byte would raise transfer charges from $0.08 to $0.20/GB before retention.

| Records/s | GB in 30 days | Pipeline JSON | Pipeline Parquet | K2 prospective, one read and 1h retained | Fits beta retention |
|---:|---:|---:|---:|---:|---|
| 10 | 18.14 | $0 | $0 | $1.45 | Yes |
| 100 | 181.44 | $9.20 | $13.14 | $14.52 | Yes |
| 1,000 | 1,814.4 | $123.51 | $176.44 | $145.20 | Yes |
| 10,000 | 18,144 | $1,266.58 | $1,809.40 | $1,452.02 | No |
| 100,000 | 181,440 | $12,697.30 | $18,139 | $14,520.24 | No |
| 1,000,000 | 1,814,400 | $127,004.50 | $181,435 | $145,202.40 | No, also needs 24 streams at peak |

[Calculator](economics.mjs) · [Machine-readable assumptions and results](economics.json)

These are incremental transport charges with available Pipeline allowances. K2 needs a consumer to persist history beyond retention. Pipelines produces files but still needs a projector for current docs and rels. Add the corresponding R2 operations and storage, compute, retries, and application costs to each respective design. The [projection cost model](../COSTS.md) prices a separate workload and cannot be added blindly with another set of allowances.

## How to use K2 safely

1. Route each logical owner consistently to a stream using a versioned map. Keep `(namespace, branch, owner, generation, sequence)` and original outbox batch IDs in the record. Freeze the old placement and verify the last receipt before repartitioning.
2. Treat [K2 subscriptions](https://developers.cloudflare.com/k2/reference/delivery-guarantees/) as at least once. Concurrent consumers can process leases out of order. Preserve original batch boundaries, buffer gaps or fall back to the general projector. A transport lease is not an outbox batch.
3. Acknowledge only after durable idempotent acceptance. Recovery needs owner watermarks, replay for missing prefixes and an independent archive. Test a crash before acknowledgement, partial leases, redelivery, lag beyond retention and a hot owner.
4. Measure the same cut through both consumers to the published head and inverse query. Vary batch size, rate, streams, readers and backlog. Distinguish producer success, first readable record, verified lease, published view and indexed view.

## Reproduce

From the parent folder, `node transport/economics.mjs` calculates transport costs. Run `node --test transport/*.test.mjs` offline to exercise the controllers and audit the [saved receipts](receipts.test.mjs). [Pipeline instructions](pipeline.md#reproduction) cover both local extraction and live probes.

These K2 commands create billable resources on Semantics.dev and clean up their own temporary objects. Use only for an authorized test. The HTTP readback command needs a configured `SEMANTICS_K2_TOKEN` with K2 configuration, produce and consume permissions plus the controller's account identity check. Avoid printing credentials. The Worker command uses the standard binding with existing deployment rights.

```sh
node transport/k2.mjs --semantics --binding
node transport/k2.mjs --semantics
node transport/k2.mjs --semantics --binding --bulk
node transport/k2.mjs --semantics --bulk
```
