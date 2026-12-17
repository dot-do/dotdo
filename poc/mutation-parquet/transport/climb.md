# Pipelines batch size and concurrency

December 17, 2026 · Semantics.dev · One private stream · Worker binding in ORD

**Start with 1,500 rows and six concurrent sends when waiting time matters.** It delivered 98% of the fastest pooled acknowledgement rate with a 989 ms median batch wait versus 2,630 ms. For larger transfers, 4,000 rows at six concurrent sends led the sweep by a narrow margin. An independent 72,000-row burst at that setting took 9.978 seconds, or **7,216 rows/s**. These are producer observations. No sink, SQL transform, source DO or query ran.

## Observations

[Raw receipt and per-batch timings](climb-1797515456678.json) · [Driver](climb.mjs) · [Worker](climb-worker.mjs) · [Scoring](climb-stats.mjs)

| Rows/send | Concurrent sends | Samples | First / second, rows/s | Pooled rows/s | p50 ms | p95 ms | Max ms |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 500 | 4 | 48 | 3,364 / 3,005 | 3,174 | 530 | 960 | 975 |
| 1,500 | 4 | 16 | 5,002 / 4,105 | 4,510 | 1,109 | 1,608 | 1,608 |
| 1,500 | 6 | 12 | 9,100 / 5,155 | 6,581 | 989 | 1,746 | 1,746 |
| 3,000 | 1 | 8 | 3,344 / 2,867 | 3,087 | 1,033 | 1,409 | 1,409 |
| 3,000 | 4 | 8 | 8,322 / 5,581 | 6,682 | 1,442 | 2,150 | 2,150 |
| 3,000 | 6 | 12 | 5,734 / 5,869 | 5,801 | 3,067 | 3,139 | 3,139 |
| 4,000 | 6 | 12 | 9,125 / 5,292 | 6,699 | 2,630 | 4,535 | 4,535 |

* **Warm-up** used four concurrent sends of 500 rows. Its 1,644 ms elapsed time is excluded. A 99,000-row pass interleaved configurations, then a second pass repeated them in reverse order. The second pass took 22.600 seconds versus 17.755 for the first. Two short observations per setting give little separation between the three fastest configurations.
* **Selection** uses summed rows divided by summed elapsed seconds. Each configuration runs an integral number of complete waves. Some have only one send per lane per trial. Quantiles use nearest rank. All tests use the [same 700-byte fixture](k2-fixture.mjs) with unique IDs. The Worker serializes and parses each row during generation to flatten string fragments. The interval includes generation and all binding waits. Worker clocks advance around I/O, so simultaneously issued calls can have identical timestamps.
* **Confirmation** ran the selected 4,000 × 6 setting for three sends per lane. Its 18 calls had median 3,236 ms, maximum 3,514 ms and 5.37 calls active on average. The controller measured 10.150 seconds through the response. Payload rate was 5.05 MB/s. Batch accumulation time is extra. At 1,000 events/s, waiting for a full 4,000-row batch alone can add almost four seconds to the oldest event.
* **Backpressure** came from each lane awaiting acceptance before sending again. There were zero rejections in the successful deployment. Adding lanes at 3,000 rows lowered observed throughput and doubled median wait. This suggests starting a feedback controller at four lanes, trialing six, and rolling back if the oldest pending timestamp or acknowledgement wait grows without improved delivery. Stop dispatch on a rejection, retain source ranges and reconcile unknown outcomes before replay.

## Boundaries

[Documented limits](https://developers.cloudflare.com/basin-pipelines/platform/limits/) include 5 MB per request and 1 GB/s per stream. A 4,000-row JSON array here occupies 2,804,001 bytes. At 701 serialized bytes per row plus array framing, the corresponding arithmetic ceilings are 7,132 rows per call and roughly 1.43 million rows/s. The offered workload was far below the latter. The [prior Semantics.dev ramp](../../../../sb-pocs/poc/results/pipelines-rate-ramp.md) used many concurrent producers and smaller events. It observed roughly 58–62 MB/s accepted by one stream and 28–34 MB/s drained by one Parquet pipeline. Those are separate measurements. This short, single-producer sweep establishes neither a sustained rate nor a delivery guarantee. [Invalid records can still be dropped after acceptance](https://developers.cloudflare.com/basin-pipelines/streams/writing-to-streams/#schema-validation).

The successful run received 138 acknowledgements for 272,000 events. JSON array payloads total 190,672,138 bytes before any binding-specific framing. Two earlier setups received 404 on [anonymous readiness](climb-1797515303446.json) and [the initial warm-up route](climb-1797515335527.json). Neither provided a successful load result. Counting the uncertain warm-up as 2,000 more attempted rows keeps the total below 280,000 and 200 MB of fixture data. All Workers and streams were verified absent. The final deployment waited 30 seconds before readiness, required anonymous HTTP 403, disabled direct stream HTTP, and used no load retries.

Run `node --test climb.test.mjs` in this folder for offline checks, including simulated rejection and recalculation from the receipts. The separate `node climb.mjs --semantics` command deploys billable temporary resources and requires authorization for a new run.
