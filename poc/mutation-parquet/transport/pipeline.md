# Pipelines ingestion and R2 delivery

**In the December 17 Semantics.dev run, four concurrent sends to one stream reached 786 rows/s through acknowledgement.** A single sender reached 193 rows/s. Splitting the same concurrency across four streams gave 700 rows/s. These are short producer tests with no downstream pipeline or sink. Readable throughput and end-to-end freshness remain unmeasured for this workload.

## Fresh producer tests

Each trial generated the [same 700-byte synthetic events as K2](k2-fixture.mjs), one hundred per batch and fifty batches, one batch per synthetic owner. The controller created new private resources only. There were 20,000 rows in total. Every batch received a success response, with no load retries.

| Producer | Streams | Concurrent sends | 5,000 rows elapsed | Rows/s | Batch p50 / p99 |
|---|---:|---:|---:|---:|---:|
| [Authenticated HTTP from Node](pipeline-ingress.json) | 1 | 1 | 28.987 s | 172 | 508 / 1,514 ms |
| [Worker binding, CMH](pipeline-binding.json) | 1 | 1 | 25.846 s | 193 | 501 / 1,453 ms |
| Worker binding, CMH | 1 | 4 | 6.361 s | 786 | 498 / 602 ms |
| Worker binding, CMH | 4 | 4 | 7.142 s | 700 | 495 / 1,307 ms |

Elapsed time starts before generating the first batch and ends after all responses. Each [binding trial](pipeline-binding.mjs) runs inside one Worker request and records controller round trip separately. Batch time starts immediately before the call. The p99 of 50 samples is the maximum by nearest rank. Four senders divide batch numbers modulo four, giving 13, 13, 12 and 12 batches. The first stream was reused across the Worker trials in table order. Each configuration ran once. These results include network, scheduling and warm-up differences. They measure neither a service ceiling nor Durable Object throughput.

The HTTP test received fifty 200 responses. The Worker tests awaited fifty successful `send()` promises each. [Cloudflare warns that a structured stream can accept invalid records and drop them](https://developers.cloudflare.com/basin-pipelines/streams/writing-to-streams/#schema-validation). No readback took place. Keep the outbox until an independent audit can reconcile exact records and owner watermarks, including missing tails.

The [preflight](pipeline-preflight.json) found seven streams, seven sinks and nine pipelines, below the [default account limits](https://developers.cloudflare.com/basin-pipelines/platform/limits/). Creation and deletion used [stream APIs](https://developers.cloudflare.com/api/resources/pipelines/subresources/streams/) with existing Wrangler authorization restricted by an account identity check. The Worker streams disabled direct HTTP. Its temporary controller required a random expiring bearer and rejected a missing credential with HTTP 403. The receipts confirm removal of all five new streams and the Worker. Existing resources and grants were unchanged.

## Follow-up with 500 rows per send

A [separate CMH run](pipeline-binding-bulk.json) kept the same 5,000 events per configuration and combined five synthetic owners per send. Ten sends per trial split 3, 3, 2 and 2 across four lanes. All thirty binding calls returned success. The temporary Worker rejected unauthenticated access and the controller confirmed deletion of the Worker and all four new streams.

| Streams | Concurrent sends | 5,000 rows elapsed | Rows/s | Batch p50 / maximum |
|---:|---:|---:|---:|---:|
| 1 | 1 | 5.734 s | 872 | 502 / 1,323 ms |
| 1 | 4 | 1.388 s | 3,602 | 410 / 978 ms |
| 4 | 4 | 2.139 s | 2,338 | 482 / 1,291 ms |

Four concurrent sends to the same stream acknowledged about 4.6 times as many rows per second as with 100-row batches. That stream had already seen the serial load. Three streams were fresh in the last trial. With ten observations per configuration, the p99 is the maximum. This comparison excludes time to accumulate a batch in a real outbox and any downstream processing.

## Earlier measurements through delivery

The [prior Semantics.dev study](../../../../data/docs/research/2026-12-15-scrape-recon/results/ch-feed.md) measured Worker-generated timestamps to the R2 file timestamp and onward to ClickHouse via S3Queue. A [fresh extraction](pipeline-history.json) uses the [raw results](../../../../data-worktrees/poc-ch-feed/packages/poc-ch-feed/results/rolls.jsonl) and the [measurement SQL](../../../../data-worktrees/poc-ch-feed/packages/poc-ch-feed/scripts/rolls.sh). Quantiles are in seconds. Each mixed trial offered 10 mutations and 200 requests per second in a single batch per second. The split trial used separate filters and sinks for those two event types.

| Sink | Configured roll | Rows / files | Write to R2 p50 / p99 | Write to ClickHouse p50 / p99 |
|---|---:|---:|---:|---:|
| Mixed | 10 s | 37,800 / 14 | 17.98 / 59.98 | 19.24 / 62.79 |
| Mixed | 30 s | 37,800 / 6 | 29.78 / 58.78 | 31.48 / 60.48 |
| Mixed | 60 s | 50,400 / 4 | 51.05 / 101.05 | 52.71 / 103.71 |
| Mutations only | 10 s | 2,400 / 23 | 16.04 / 26.04 | 17.11 / 27.69 |
| Requests only | 60 s | 48,000 / 4 | 48.04 / 90.04 | 49.81 / 92.14 |

File timestamps approximate object delivery. A new consumer would still need to discover, read, verify and project those files. In a separate [datasets.do experiment](../../../../datasets.do/migration/live-pipeline/README.md), the [receipt](../../../../datasets.do/migration/live-pipeline/receipt.json) shows 97.679 seconds to verify two encrypted events in one Iceberg Parquet file with a 30-second roll. That observation includes polling, decryption and verification.

**Why the fresh run stopped at acknowledgement.** A [JSON R2 sink](https://developers.cloudflare.com/basin-pipelines/sinks/available-sinks/r2/) requires an Object Read & Write key pair and supports a minimum 10-second roll. No suitable R2 pair was injected. The installed Wrangler fallback would authorize a new service token. [Temporary R2 credentials](https://developers.cloudflare.com/r2/api/s3/temporary-credentials/) require a parent R2 token and a session token, while the [sink API](https://developers.cloudflare.com/api/resources/pipelines/subresources/sinks/methods/create/) exposes only an access key ID and secret in its credentials object. No extra credential was created or borrowed. A future matched delivery run needs an isolated bucket and a sink authorized for that bucket. Use uncompressed NDJSON, a passthrough SELECT, and compare every emitted field against the 5,000-row source by owner, generation and sequence before reporting a readable rate.

## Reproduction

Run `node pipeline-history.mjs` here with the two sibling repositories available, or pass paths to `rolls.jsonl` and `receipt.json` in that order. This is offline. `node pipeline-preflight.mjs --semantics` checks account identity and inventories without writes.

The following commands create temporary resources, ingest synthetic data and incur potential charges. Use only for an authorized fresh trial. The [driver](pipeline-ingress.mjs) verifies the account, stream configuration and cleanup. The [Worker wrapper](pipeline-worker.mjs) retries readiness and cleanup only. Investigate interrupted or uncertain submissions before another run.

```sh
node pipeline-ingress.mjs --semantics
node pipeline-ingress.mjs --semantics --worker
node pipeline-ingress.mjs --semantics --worker --bulk
```
