# First correct authorized read

For every verified mutation, measure the time between its source commit and the first successful, independently checked answer covering its position. Include interrupted publication, managed checks, compaction, retries and recovery. Report p50, p95 and p99 separately using the nearest rank. A failed window can inform diagnosis but cannot establish a win.

## Local comparisons at two offers per second

| Trial | Observations per arm | p50 ms | p95 ms | p99 ms | Admission |
|---|---:|---:|---:|---:|---|
| [Original short screen](../../../poc/mutation-parquet/handoff/evidence/latency-1797526791156.json), clock v2 | 3 × 60 | 1,039 → 32 (32.90×) | 1,090 → 58 (18.74×) | 2,076 → 549 (3.78×) | Six passes |
| [Short repeat](../../../poc/mutation-parquet/handoff/evidence/latency-1797537737311.json), UTC v3 | 3 × 60 | 1,048 → 35 (29.94×) | 1,079 → 61 (17.69×) | 2,070 → 572 (3.62×) | Six passes |
| [W4 and W5](../../../poc/mutation-parquet/handoff/evidence/latency-1797528302072.json), UTC v3 | 7,200 | 1,059 → 32 (33.09×) | 1,295 → 142 (9.12×) | 2,333 → 3,609 (0.65×) | W4 passed. W5 failed timing, freshness and audit age. |

Each row compares the checkpoint control to receipt-driven journal publication with one shard, overlapping writes and a shared query session. Ratios use the median per arm before rounding. The v3 short repeat's median of three **paired** ratios was 28.32×, 17.66× and 3.62×. Keep different clocks and durations separate. The recorded Worker bundle, driver and sustained engine are frozen within each comparison. Repository HEAD can advance between trials. The release audit ties both hour-long arms to independent replays.

At 60 positions, p99 is the maximum, p95 is observation 57 and p50 is observation 30. The control polls every second while offers arrive every half second. On the first v3 control the two middle observations were 612 and 1,044 ms. The short p50 is particularly sensitive to alignment. The faster arm also raised publication PUT attempts from 860 to 1,176 over the three v3 pairs. These are local query results. The hour's p99 regression and missing all-in costs preclude any 10× claim.

The W4 p95 implies a 129.5 ms goal. With integer UTC observations at most 360 of 7,200 can exceed 129 ms. W5 had 562 such observations, 549 on passes that also checked managed delivery. Moving 202 across this threshold would address p95 alone. The clustered delays reaching 23,171 ms require their own fix. Screen changes with the same managed cadence, independent raw sink replay and unmodified backlog and freshness limits.

## Reproduce

Use the runtime's locked dependencies, Node 22.19+ and a quiet host. From `packages/runtime`, launch the short pair sequence or the two sequential hours. Retain the campaign JSON and all private directories until their hashes and offline replay have been verified.

```sh
DOTDO_ARCHIVE_HANDLES=8192 node bench/receipt-pairs.ts --local 30 2 --diagnostics
DOTDO_ARCHIVE_HANDLES=8192 node bench/receipt-pairs.ts --local 3600 2 --diagnostics
```

To check recorded summaries from the repository root, run the following commands with the relevant campaign and settled trial directories. The first command requires the matching receipt in the evidence folder. The last two use only the sanitized archive.

```sh
node poc/mutation-parquet/handoff/latency.ts receipt-1797537737311
node poc/mutation-parquet/handoff/release-audit.ts --full
node --test poc/mutation-parquet/handoff/release-audit.test.ts
```

The optional last argument to `latency.ts` selects a private parent directory instead of the OS temporary directory. It requires closed, hash-matched databases and results. If SQLite reader sidecars remain after the process exits, first verify there are no writers, the WAL contains zero bytes and the database already hashes to the sealed receipt. Use a separate private copy of that database and result with their original directory names. Never ignore a nonempty WAL, edit a settled trial or discard a failed arm. The v2 recheck used this separate-copy procedure. Verify the same hash before and after immutable reads.
