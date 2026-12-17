# Compact mutation batches for a Pipelines JSON sink

**For the synthetic 700-byte transport fixture, 50 mutations per owner record captured most of the byte savings.** Encoding 100 reduced 406.24 bytes per mutation to 403.16. The original fixture contains an average of 385.15 high-entropy ASCII content bytes. Sending them unchanged sets a hard floor for this particular layout. Repetitive prose or metadata-only changes behave very differently.

Run `node --test envelope/codec.test.mjs` and `node envelope/run.mjs > envelope/results.json` from `poc/mutation-parquet`. The [local workerd harness](worker.mjs) serializes 5,000 [synthetic changes](../transport/k2-fixture.mjs) in ten 500-mutation requests. Each owner contributes 100 contiguous changes. A simulated uncompressed NDJSON sink passes through the declared fields. The harness decodes every record and compares every member's JSON exactly. [Results](results.json) include samples, field and request maxima, and cost projections for each case.

| Input bytes per mutation | Raw | v1 tuples | v2 columns | v3 split | v4 gzip all |
|---|---:|---:|---:|---:|---:|
| Original high-entropy content | 700 | 668.58 | 501.27 | 403.16 | 413.34 |
| Empty content | 314.85 | 283.15 | 111.15 | 17.79 | 17.81 |
| Repeated address text | 700 | 668.58 | 501.27 | 403.16 | 29.54 |

The [codec](codec.mjs) uses one flat record with required `v` and `n` int32 fields for version and member count, plus `p` and `c` strings. V1 serializes tuples in a fixed 13-field order. V2 transposes those fields and folds constant columns to scalars. V3 replaces content with its UTF-16 length, then gzips and base64-encodes the columns into `p` and concatenates raw content into `c`. V4 gzips the full column layout. All versions preserve nested data and relationship JSON as strings. The envelope carries only one namespace, branch, object and generation with contiguous sequence numbers. Unrecognized member fields fail closed. Production requires schema evolution, authenticated payloads, replay checks and independent source watermarks.

For 500 changes across five complete owners, send five records from `await pack(ownerRows, 3)` in one binding call. Read each record with `await unpack(record)`. Project the four fields explicitly. SQL sees the envelope and cannot filter individual changes. This trade works for an archive or replay consumer that can decode batches. Keep separate typed rows where per-event transformations are essential.

## Size and latency

The [published limits](https://developers.cloudflare.com/basin-pipelines/platform/limits/) give 5 MB per ingestion request and 1 GB/s per stream. I found no separate documented row, string-field, or per-event metadata byte limit there or in the [stream schema documentation](https://developers.cloudflare.com/basin-pipelines/streams/manage-streams/). The harness caps a serialized envelope at 64,000 bytes and a request at 4,500,000 bytes. These are local safeguards. V1 hit the envelope cap on both 700-byte variants and split each owner into two records. V3 peaked at 40,991 bytes per row, 39,238 per field and 203,797 per request. [Invalid schema events can be dropped after acceptance](https://developers.cloudflare.com/basin-pipelines/streams/writing-to-streams/#schema-validation). A live trial must verify the downstream count and contents, any metadata added, and the usage meter.

For the original fixture, local median wall time for all 5,000 members was 65.45 ms raw, 53.94 ms v2, 66.39 ms v3 and 164.53 ms v4. These are three runs after warm-up, including generation, dispatch, serialization, simulated sink processing, decompression and verification. They measure neither producer CPU alone nor delivery latency. At 100 evenly spaced changes/s per owner, waiting for 100 takes the first member 990 ms and the average member 495 ms. At 50 the corresponding waits are 490 ms and 245 ms. Set a maximum age and flush partial batches for sparse owners. The [earlier hosted sink observations](../transport/pipeline-history.json) still apply as separate evidence about file visibility.

## Modeled transport costs

[Basin pricing](https://developers.cloudflare.com/basin/platform/pricing/) lists free ingress, $0.04/GB for SQL transforms and $0.03/GB for JSON delivery after separate monthly allowances of 50 GB each. The sink allowance is shared across destinations and uses uncompressed delivery size. [R2 JSON sinks](https://developers.cloudflare.com/basin-pipelines/sinks/available-sinks/r2/) write NDJSON. Applying gzip at the sink alone therefore does not earn the modeled savings. These estimates assume one pass-through transform and one JSON destination with both allowances available. Input is the summed serialized record bytes excluding array framing. Output adds one LF per record. The original v3 trial had 2,015,812 input bytes, 2,015,872 request bytes and 2,015,862 output bytes. Actual metering may vary with framing and metadata.

| Mutations/s | Raw 700 B | Original v3 | Empty v3 | Repeated text v4 |
|---:|---:|---:|---:|---:|
| 1 or 10 | $0 | $0 | $0 | $0 |
| 100 | $9.21 | $3.82 | $0 | $0 |
| 1,000 | $123.59 | $69.65 | $0 | $1.86 |
| 10,000 | $1,267.36 | $728.01 | $28.78 | $50.10 |
| 100,000 | $12,705.08 | $7,311.56 | $319.35 | $532.49 |
| 1,000,000 | $127,082.26 | $73,147.06 | $3,224.95 | $5,356.36 |

Thirty days, decimal GB, no extra metadata, retries, compute, R2, storage, or downstream charges. High-volume rows are arithmetic scenarios. No hosted calls were made.
