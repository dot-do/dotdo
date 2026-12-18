# Pricing a disposable Cloudflare pilot

Run the offline analyzer from `packages/runtime` with Node 22.19 or newer. It uses only the named JSON files. It never contacts Cloudflare or opens an auth helper.

```sh
node --test bench/cost.test.ts
node bench/cost.ts ../../poc/mutation-parquet/handoff/evidence/pilot-1797523076691.json
node bench/cost.ts ../../poc/mutation-parquet/handoff/evidence/pilot-1797522537434.json
node bench/cost.ts ../../poc/mutation-parquet/handoff/evidence/analytics-69b2b658b3b793842a63d81d.json
```

A second argument may name a sanitized measurements file. Copy the exact UTC `started` value from the receipt. Include an evidence reference in `source` and the measured quantities in `usage`. The analyzer records only the reference's SHA-256. An optional `inventorySHA256` must match the original private inventory digest recorded in the archived receipt. The following is an empty template for C1.

```json
{
  "started": "2026-12-17T15:57:56.691Z",
  "source": "replace-with-the-retained-query-evidence-reference",
  "usage": {}
}
```

Each measured dimension supersedes its application estimate. Missing and null inputs remain unknown or conditional. Explicit zero requires evidence. `prices.missing` lists every dimension lacking scoped measurements. `scopedSubtotalUSD` includes only supplied meters, while `conditionalSubtotalUSD` includes those plus available proxies. Both use prorated public overage rates. Neither includes the subscription or account allowances. The program always leaves the invoice and all-in fields null. A resource label alone cannot authenticate an observation. Keep the query, time range, grouping, response hash, sampling information and supporting receipt together.

## Existing evidence

These calculations use the original receipts without an added measurements file. They describe different activities. Each row covers a different set of observed counters.

| Evidence | Recorded facts | Conditional public-rate subtotal |
| --- | --- | --- |
| [C1](../../../poc/mutation-parquet/handoff/evidence/pilot-1797523076691.json) | 20 verified, 17 duplicates, 62,038 ms p99, latency gate failed. 68 client attempts plus two anonymous probes. Two publication meters for 21 sync attempts. 736 SQL reads and 166 writes across the owner and registry. | $0.00029925835, including 17 Class A and 89 Class B operation proxies, 42,605 bytes for each pipeline dimension, SQL and HTTP attempts. |
| [P6](../../../poc/mutation-parquet/handoff/evidence/pilot-1797522537434.json) | 111 client attempts, two anonymous probes, 107 query reads, 182 controller calls. Eight unique versions and two duplicates. Four files totaled 2,560 compressed and 8,470 decoded bytes. | $0.0000730129 for HTTP attempts, query reads and the two pipeline byte proxies. No source SQL or publication meter in this receipt. |
| [A1](../../../poc/mutation-parquet/handoff/evidence/analytics-69b2b658b3b793842a63d81d.json) | Separate Iceberg replay. Seven HTTP 404s and 12 successful SQL queries. 71,848 bytes scanned. Five sender requests and 18,959 input bytes. | $0.000300 for 12 successful minimum scans, $0.0000018959 for two delivery-size proxies and $0.00000150 for sender requests. The recorded $0.0004768959 conservatively included all 19 scan attempts and excluded sender requests. |

No trial establishes a cost per million for the release. C1's arithmetic normalization of $14.9629175 per million covers a small rejected sample. It omits total CPU, object duration, RPCs, background reconciliation, physical storage, unseen I/O, queue processing, observer resources and recovery. The charge for unsuccessful attempts, retries, tests and provisioning also matters. The controller request count is a separate management-plane observation. Its R2 requests can incur storage operation charges. Never add all controller requests to the Worker count.

C1's 16 coordinator and partition PUT attempts plus one archive listing give the Class A proxy. Seventy-two query reads, 16 publication reads and one archive GET give the Class B proxy. Source audit reads already occur inside coordinator reads. Ranges, metadata and footers are subsets. Failed conditional writes, failed polls, background workers, proof verification, segment reads and unseen bucket requests require operation-level reconciliation. The screen's SQL example includes 114 owner writes and 52 registry writes. Cursor deltas require matching instance IDs throughout each measurement. Alarm firings do not count how often the application scheduled alarms. The full query counters include verifier work.

## Rates and invoice risk

Snapshot dated 17 December 2026 in USD, using Workers Paid Standard, SQLite DOs, R2 Standard and public non-enterprise Basin pricing. Confirm plan, region, subscription date, taxes and negotiated rates independently. The optional usage keys below are **individual units**, including all applicable retries and verification.

| Measurement keys | Rate and boundary |
| --- | --- |
| `workerRequests`, `workerCpuMs` | [Workers Standard](https://developers.cloudflare.com/workers/platform/pricing/) charges $0.30 per million beyond 10M requests, and $0.02 per million CPU ms beyond 30M. The account plan starts at $5/month. |
| `doRequests`, `doGBSeconds` | [Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/) include 1M requests and 400k GB-s. Excess costs $0.15/M requests and $12.50/M GB-s. Stub method calls and alarm invocations count. Overlapping activity on the same object shares wall time. Hibernation-eligible idle intervals are excluded. |
| `sqlReads`, `sqlWrites`, `sqlGBMonths` | [DO SQLite](https://developers.cloudflare.com/durable-objects/platform/pricing/) includes 25B reads, 50M writes and 5 GB-month. Excess costs $0.001/M reads, $1/M writes, $0.20/GB-month. Include deletes, `setAlarm`, hidden KV and [index updates](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/). |
| `r2A`, `r2B`, `r2GBMonths` | [R2 Standard](https://developers.cloudflare.com/r2/pricing/) includes 1M A, 10M B and 10 GB-month. Excess costs $4.50/M A, $0.36/M B and $0.015/GB-month for this December snapshot. The announced $0.0185 rate starts Jan 1, 2027 for new subscriptions and Mar 15 for existing ones. Standard has no minimum retention. Storage uses daily peaks averaged over 30 days. A final deletion size cannot establish the peak. |
| `queueOps` | [Queues](https://developers.cloudflare.com/queues/platform/pricing/) includes 1M operations then $0.40/M. Count each message per 64,000-byte chunk including metadata, writes, reads, deletion, retry reads and dead-letter delivery. Account queue-count pricing is separate. |
| `transformGB`, `jsonSinkGB`, `icebergSinkGB` | [Basin Pipelines](https://developers.cloudflare.com/basin/platform/pricing/) includes 50 GB for transforms and 50 GB shared across sinks. Ingress is free. Price transforms at $0.04/GB, JSON delivery at $0.03/GB and Iceberg at $0.06/GB. Use uncompressed delivery. Confirm actual transform treatment for a passthrough statement. |
| `basinSqlGB`, `catalogOps`, `catalogCompactionGB`, `catalogCompactionObjects` | [Basin SQL and Catalog](https://developers.cloudflare.com/basin/platform/pricing/) charge $0.0025/GB compressed scans after 10 GB, with a 10 MB minimum per successful query. Catalog costs $9/M operations over 1M. Optional compaction costs $0.005/GB over 10 GB plus $2/M objects over 1M. R2 applies separately. |

The [pilot](../preview/pilot.ts) limits 300 client calls, 50 attempted mutations, 10 MiB of client bodies and 900 seconds of authorization. The [controller](../preview/cloud.ts) limits calls and download bytes. A configured 10,000 ms CPU limit applies per invocation. The estimates of 500 Worker invocations, 25,000 DO requests, seven active objects (eight with restoration), SQL rows, R2 operations, queues, pipeline GB and retained GB-months are assumptions. Asynchronous work, unauthenticated traffic, retries or incomplete cleanup can exceed them.

At those assumptions the non-branch envelope is $0.38873 using the prospective R2 rate and $0.38838 at the December rate. It is a marginal estimate under a $1 planning threshold. Account-wide DO and R2 excess rounds upward by billing unit after allowances. Adding the modeled DO and R2 quantities to unused account allowances costs zero on those dimensions. Starting every such meter exactly at its allowance instead incurs $18.726 in steps, including $12.50 for duration and $4.50 for Class A. These are conditional scenarios for the specified dimensions alone. Never multiply that block cost by each trial. Aggregate by billing cycle before computing the difference. `blockDelta(meter, before, increment)` evaluates a single account dimension.

## Independent measurements

No credentials or active API calls are part of this analyzer. For an authorized collector, restrict every query to the Semantics.dev account, the original disposable resource identifiers and a closed trial interval. Record create and delete timestamps, plus short time padding if aggregation buckets straddle the trial. Only pad when the names were unique for the entire interval. Distinguish the client window and total resource lifetime. Keep raw IDs and authorization in private operator storage. Published receipt hashes cannot substitute for IDs.

Use the [GraphQL Analytics API](https://developers.cloudflare.com/analytics/graphql-api/) and inspect the current field descriptions on the selected account. The query below is a template for one DO namespace. Run it once per unique namespace and reconcile totals with the application roster. Confirm field availability and variable types via introspection. The [existing scoped probe](../../../poc/mutation-parquet/export/meters.mjs) also cross-checks minute filters and object groups. Its saved [empty response](../../../poc/mutation-parquet/export/meters-1797516106610.json) illustrates why missing rows are unknown.

```graphql
query Trial($a:String!, $ns:String!, $s:Time!, $u:Time!) {
  viewer { accounts(filter:{accountTag:$a}) {
    calls: durableObjectsInvocationsAdaptiveGroups(limit:100,
      filter:{namespaceId:$ns, datetime_geq:$s, datetime_lt:$u}) {
      dimensions { objectId }
      sum { requests }
    }
    usage: durableObjectsPeriodicGroups(limit:100,
      filter:{namespaceId:$ns, datetime_geq:$s, datetime_lt:$u}) {
      dimensions { objectId }
      sum { activeTime duration rowsRead rowsWritten }
    }
  } }
}
```

The [DO datasets](https://developers.cloudflare.com/durable-objects/observability/metrics-and-analytics/) expose multiple time dimensions. In the [schema reference](https://cfdata.lol/graphql/#accountdurableobjectsperiodicgroupssum), `sum.duration` is already memory-weighted GB-s. Pass it directly into `doGBSeconds`. Only when using `sum.activeTime` in microseconds with 128 MB allocations, cross-check with `activeTime / 1_000_000 * 0.128`. Never multiply duration by memory again or sum overlapping request durations. Three continuously active objects over C1's entire 146.968-second receipt window would consume 56.435712 GB-s or $0.0007054464 gross. Actual active time requires a meter.

Within the same account query, select the following datasets separately with the same time filters. Do not resubmit an unsuccessful scoped query with a wider resource filter.

| Scope | Dataset and selections |
| --- | --- |
| [Worker script](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/configuration/observability/) | `workersInvocationsAdaptive` filtered by `scriptName`. Select `sum { requests errors cpuTimeUs }`. Confirm the [schema's CPU units](https://cfdata.lol/graphql/#accountworkersinvocationsadaptivesum) and divide µs by 1,000. Keep separate startup metrics for reconciliation. GC is already included. Percentiles cannot yield total CPU. |
| [R2 bucket](https://developers.cloudflare.com/r2/platform/metrics-analytics/) | `r2OperationsAdaptiveGroups`, filter `bucketName`, group by `actionType actionStatus`, sum `requests`. Classify operations from the rate card. LIST and PUT usually belong to A, GET and HEAD to B, DELETE is free. Retain unknown or failed statuses separately. Use `r2StorageAdaptiveGroups` for timestamped `payloadSize` and `metadataSize`. |
| [Pipeline and sink](https://developers.cloudflare.com/basin-pipelines/observability/metrics/) | `pipelinesOperatorAdaptiveGroups` with `pipelineId` and `streamId_neq: ""`, sum `bytesIn recordsIn decodeErrors`. For `pipelinesSinkAdaptiveGroups` filter exact `pipelineId` and `sinkId`, sum `bytesWritten uncompressedBytesWritten recordsWritten filesWritten`. Convert bytes to decimal GB. A sealed segment is a separate R2 object. Charge only the notice stream to Pipelines. |
| [Trial queue and DLQ](https://developers.cloudflare.com/queues/observability/metrics/) | `queueMessageOperationsAdaptiveGroups` filtered by each `queueId`, sum `billableOperations`, group by `actionType` and `outcome` when supported. Avoid charging retries twice. |

Check ingestion delay, group truncation and [adaptive sampling](https://developers.cloudflare.com/analytics/faq/graphql-api-inconsistent-results/). Preserve confidence intervals when available. Exclude incomplete or cross-tenant totals. A zero group count on a deleted resource does not establish zero use. The [billable usage dashboard](https://developers.cloudflare.com/billing/manage/billable-usage/) provides daily account-level data to authorized pay-as-you-go billing readers. Reconcile its completed-cycle overage with invoices. It cannot isolate concurrent unrelated workloads without independent attribution.

## Testing a 10× cost reduction

At C1's conditional rates the 166 cursor writes alone cost $0.000166. Keeping those writes unchanged requires at least $0.00166 in control cost over the same workload to make a 10× reduction arithmetically possible. The two pipeline byte proxies together contribute $0.00000298235. A private PUT and one GET cost $0.00000486, requiring 69,429 bytes of avoided processing when both pipeline dimensions apply, or 162,000 bytes for JSON delivery alone. Additional reads, storage, CPU and retries raise that threshold.

1. Measure repeated registry writes and per-mutation index maintenance. Compare transactionally packed immutable journal intervals plus a bounded receipt lookup against the same replay, history and single-winner tests.
2. Coalesce immutable fragment publication by stable route and actual arrival density. Avoid waiting merely to fill batches. Test exact reverse coverage and read costs under compaction and fault recovery.
3. Compare direct and sealed delivery only after counting every private fetch and retention charge. Include sparse traffic and hibernation so an active coordinator cannot hide idle duration.
4. Preserve a fresh matched control and bracket each arm with an observed higher failed load. Apply the [sustained protocol](PROTOCOL.md) and [paired score](../../../poc/mutation-parquet/handoff/SCORE.md) only after every material meter has independent evidence.

## Hosted endurance evidence

Only the isolated control and compact profiles in [limits.ts](../preview/limits.ts)
qualify for this collection path. A two-minute shakedown and a one-hour offer
have different grant lifetimes and cost envelopes. Neither is a capacity
bracket. The application counters and admission estimates are conditional.

From the dotdo checkout root, retain the private control receipt, run record,
SQLite journal and sink bytes. Use the launch timestamp and private preview
seed from that run. The first and third commands below are offline. The
middle command performs provider reads only on the authorized account.

```sh
node poc/mutation-parquet/handoff/capture.ts "$run" "$seed"
# Wait at least 15 minutes after verified teardown. Start within 24 hours of setup.
node packages/runtime/preview/meters.ts --semantics "$seed" "$run" --diagnose
# Use the last timestamp from the printed dotdo-meters filename.
node poc/mutation-parquet/handoff/usage.ts "$run" "$read"
node packages/runtime/bench/cost.ts "poc/mutation-parquet/handoff/evidence/pilot-$run.json" "poc/mutation-parquet/handoff/evidence/usage-$run-$read.json"
```

Capture retains rejected trials for diagnosis. Metering additionally requires
an exact match to both private inputs, the grant, all resource identities,
the Worker upload, workload and revision hashes, the configured one-owner
and one-projector topology, HTTP and evidence bounds, the controller split
and verified teardown. The cleanup interval can extend up to 30 minutes
beyond the grant budget. Reconcile exact-key confirmations and separately
recorded absences against the original object count. Leave unresolved
receipts unpriced. Audit the retained trial separately with
`node packages/runtime/bench/audit-window.ts "$trial_directory"`.

Each measurement permits at most 16 read-only GraphQL calls with exact
resource filters, a 20-second timeout and 1 MiB response bound per call.
HTTP 401, 403 or 429 stops subsequent calls. The primary interval starts
one minute before the floor of setup time and ends two minutes after the
ceiling of verified cleanup time. Keep query and response fingerprints.
Two Worker and two DO diagnostics keep the same resource identities.
The narrow Worker probe selects request and error counts alone to isolate the
effect of including CPU. Wider probes cover the surrounding clock hours up
to the latest full minute. They cannot replace missing primary rows.

A missing namespace prevents DO totals. A missing dead-letter queue prevents
a queue total. An absent successful R2 operation class remains unknown.
Only successful operations enumerated in the [R2 rate card](https://developers.cloudflare.com/r2/pricing/)
contribute to each class. An observed file size at removal cannot price
retained storage. A zero input or output byte count for a nonempty stream
is withheld. Keep compressed archive reads separate from uncompressed
pipeline bytes. [GraphQL sampling](https://developers.cloudflare.com/analytics/faq/graphql-api-inconsistent-results/)
and [Durable Object reporting](https://developers.cloudflare.com/durable-objects/observability/metrics-and-analytics/)
require reconciliation with the application. If scoped values fall below
their application proxies, the endurance estimate keeps the application
quantity conditional and flags the disagreement. No missing category,
diagnostic row, or diagnostic subtotal can certify an all-in score.

Offline verification from `packages/runtime` uses
`node --test preview/usage.test.ts bench/cost.test.ts`. The integrated fixture
substitutes an in-memory filesystem, fake session and mock GraphQL endpoint.
