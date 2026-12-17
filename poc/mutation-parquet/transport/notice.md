# Referencing immutable batches through Pipelines

December 17, 2026 · Semantics.dev · [verified receipt](notice-verified.json) · [scores](notice-score.json)

**Use Pipelines to announce a committed batch when a private copy of every mutation is already durable or the batch is large enough to justify a separate PUT.** A current-state Parquet file loses intermediate changes. Keep the complete change records and a durable reference to them for the replay window.

## Measured

A private Worker issued two 4,000-row sends per invocation. Three concurrent invocations produced 24,000 changes per arm. We ran full records, references, references, then full records on one private stream, one pass-through transform and the existing isolated benchmark JSON gzip sink with a 10 s roll. The reference arm first PUT each uncompressed NDJSON file in a fresh private R2 bucket, using a conditional create, then sent its key, count, range and SHA-256. No prior stream or sink was edited. Every record carried a test tag.

| Quantity | Full rows | References |
|---|---:|---:|
| Verified source mutations | 48,000 | 48,000 |
| Records through Pipelines | 48,000 | 12 |
| Tagged NDJSON bytes through Pipelines | 35,568,000 | 3,900 |
| NDJSON bytes excluding test tag | 33,648,000 | 3,420 |
| Additional private log bytes | 0 | 33,648,000 |
| Client through producer responses, rows/s pooled | 10,681 | 15,233 |
| Client throughput in each arm, rows/s | 8,721 / 13,777 | 14,423 / 16,140 |
| Batch p50 through send response incl. generation and any PUT | 1,606 ms | 1,260 ms |
| Batch p50 through durable object-store PUT | — | 540 ms |
| Median batch start to sink file timestamp | 24.88 s | 26.37 s |

All 48,012 sink records landed in **one** compressed file. File times share the same endpoint, so they cannot rank the two approaches for freshness. The 540 ms figure ends at the immutable upload. A complete branch or reverse query still needs discovery, projection and publication. This compares short bursts with prefilled batches. At 100 changes/s, filling 4,000 changes takes 40 s. Flush on age or size and route partial batches through the [smaller envelope](../envelope/README.md) when latency matters. At steady high volume choose the number of producers by measured backlog and [prior drain rates](../../../../sb-pocs/poc/results/pipelines-rate-ramp.md).

**Audit.** The [initial collector](notice-1797516056308.json) used `limit` on the R2 list endpoint. It returned the first 20 files, all old. A separate read with `per_page` found 224 entries before cleanup. The recovered file contained only this run’s tag. We fetched all twelve referenced private objects while the bucket existed. The [verifier](notice-proof.mjs) compared every field, start, row count and digest with the generated inputs. A second download matched the sink object's SHA-256. We removed that exact output after rechecking its ETag and confirmed all 223 other keys and ETags remained. The Worker, test bucket, stream and transform were deleted. The [controller](notice.mjs) now uses `per_page` and rejects a full page. The updated collection path was tested against the saved fixture and the recovery read. The original live campaign ran once.

## Marginal model

Billing is based on [transform volume and uncompressed sink delivery](https://developers.cloudflare.com/basin/platform/pricing/). The 9,120× reduction with tags and 9,839× without measure serialized bytes crossing Pipelines. They do not predict the account bill. For a conservative comparison, give the full-row path zero extra storage cost. Price the reference path with [R2 Standard](https://developers.cloudflare.com/r2/pricing/) at $4.50/M PUTs, $0.36/M GETs and $0.015/GB-month, one private PUT and one GET per segment, uncompressed storage and [Worker CPU](https://developers.cloudflare.com/workers/platform/pricing/) at $0.02/M ms. Apply the same 701-byte NDJSON proxy for input and output. Exclude allowances, billing increments, shared sink objects, outbox, retries, common compute, compaction and subsequent reads. CPU is a scenario assumption.

| Per million mutations | Marginal USD | Savings vs full | Savings vs compact |
|---|---:|---:|---:|
| Full row at 701 B | 0.04907 | 1× | — |
| Compact envelope at ~404 B | 0.02829 | 1.73× | 1× |
| 100 per reference, 1 day, 25 ms extra CPU per batch | 0.05415 | 0.91× | 0.52× |
| 500 per reference, same assumptions | 0.01111 | 4.42× | 2.55× |
| 4,000 per reference, same assumptions | 0.00170 | **28.94×** | **16.69×** |
| 4,000 per reference, 30 days, 25 ms CPU | 0.01186 | 4.14× | 2.39× |

For production, authenticate the producer, bind references to tenant, branch, generation, codec, digest and exact per-owner sequence intervals. Upload before publishing the notice. Log pending notices durably, make retries idempotent and reconcile unannounced objects. Pin objects for all active branches, consumers and backups before pruning. The experiment uses a fixed generator, explicit immutable keys and a synthetic ordinal range. Crash recovery and a continuously running consumer remain to be tested.

Recalculate with `node transport/notice-score.mjs`. `node transport/notice.mjs --semantics` runs an authorized live experiment only, checks the account and named private benchmark sink, and creates temporary billable resources.
