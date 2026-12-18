# First correct authorized read

For every verified mutation, measure the time between its source commit and the first successful, independently checked answer covering its position. Include interrupted publication, managed checks, compaction, retries and recovery. Report p50, p95 and p99 separately using the nearest rank. A failed window can inform diagnosis but cannot establish a win.

## Local comparisons at two offers per second

| Trial | Observations per arm | p50 ms | p95 ms | p99 ms | Admission |
|---|---:|---:|---:|---:|---|
| [Original short screen](../../../poc/mutation-parquet/handoff/evidence/latency-1797526791156.json), clock v2 | 3 × 60 | 1,039 → 32 (32.90×) | 1,090 → 58 (18.74×) | 2,076 → 549 (3.78×) | Six passes |
| [Short repeat](../../../poc/mutation-parquet/handoff/evidence/latency-1797537737311.json), UTC v3 | 3 × 60 | 1,048 → 35 (29.94×) | 1,079 → 61 (17.69×) | 2,070 → 572 (3.62×) | Six passes |
| [W4 and W5](../../../poc/mutation-parquet/handoff/evidence/latency-1797528302072.json), UTC v3 | 7,200 | 1,059 → 32 (33.09×) | 1,295 → 142 (9.12×) | 2,333 → 3,609 (0.65×) | W4 passed. W5 failed timing, freshness and audit age. |
| [W6 and W7](../../../poc/mutation-parquet/handoff/evidence/latency-1797552212037.json), UTC v3, parallel candidate | 7,200 | 1,057 → 35 (30.20×) | 1,241 → 110 (11.28×) | 2,774 → 136 (20.40×) | W6 failed freshness. W7 passed. |
| [W8 and W9](../../../poc/mutation-parquet/handoff/evidence/latency-1797560032387.json), UTC v3, unchanged repeat | 7,200 | 1,040 → 35 (29.71×) | 1,188 → 109 (10.90×) | 1,218 → 129 (9.44×) | Both passed. |

Each row compares the checkpoint control to receipt-driven journal publication with one shard, overlapping writes and a shared query session. Ratios use the median per arm before rounding. The v3 short repeat's median of three **paired** ratios was 28.32×, 17.66× and 3.62×. Keep different clocks and durations separate. The recorded Worker bundle, driver and sustained engine are frozen within each comparison. Repository HEAD can advance between trials. The release audit ties both hour-long arms to independent replays.

At 60 positions, p99 is the maximum, p95 is observation 57 and p50 is observation 30. The control polls every second while offers arrive every half second. On the first v3 control the two middle observations were 612 and 1,044 ms. The short p50 is particularly sensitive to alignment. The faster arm also raised publication PUT attempts from 860 to 1,176 over the three v3 pairs. These are local query results. The first hour comparison regressed on p99. Keep the short results separate from sustained runs.

The W4 p95 implies a 129.5 ms goal. With integer UTC observations at most 360 of 7,200 can exceed 129 ms. W5 had 562 such observations, 549 on passes that also checked managed delivery. Moving 202 across this threshold would address p95 alone. The clustered delays reaching 23,171 ms require their own fix. Screen changes with the same managed cadence, independent raw sink replay and unmodified backlog and freshness limits.

## What changed in the tail

W6 and W7 used the same Worker, host sources and grant of 8,192 descriptors. W7 added [two local inventory workers](ARCHIVE-LANES.md) to the receipt strategy. The hour includes the midpoint publication failure. W7 reached 633 ms on that interruption. The independent observer rechecked six authorized answers on every cut. The 10× ratios above describe **time to the first correct query**. Requiring managed sink coverage as well moves p95 from [1,248](../../../poc/mutation-parquet/handoff/evidence/overlap-w6.json) to [1,089](../../../poc/mutation-parquet/handoff/evidence/overlap-w7.json) ms, a factor of 1.15.

W6 exceeded the 2,500 ms p99 limit. Of 95 positions over 2,500 ms, 94 clustered in three periods near minutes 25, 34 and 37. The 5,005 ms maximum on position 3,063 also exceeded the 5,000 ms pending limit. Four of five simultaneous main and peer pauses did not overlap a scan. These observations cannot establish a host-wide cause. W7 p95 rose from 65 to 132 ms between its first and last ten minutes. Rerun both arms without changing the schedule or deleting outliers. Do not substitute an earlier control from a different build.

## Unchanged repeat

W8 and W9 reproduced the W6 and W7 source hashes with fresh state. The [control](../../../poc/mutation-parquet/handoff/evidence/window-w8.json) and [candidate](../../../poc/mutation-parquet/handoff/evidence/window-w9.json) passed full replay. A new position was covered under continued writes after [1,001 ms](../../../poc/mutation-parquet/handoff/evidence/overlap-w8.json) and [522 ms](../../../poc/mutation-parquet/handoff/evidence/overlap-w9.json), respectively. Including sink confirmation, p95 was 1,193 → 1,091 ms. Both campaigns ran the control first.

At rank 7,128 a 10× query improvement requires ≤121 ms. W9 had 156 reads above this mark, all on joint managed sweeps. At least 84 would have to cross it. Journal-only p99 was 59 ms. The last ten minutes yielded 1,217 → 126 ms at p95 and 1,262 → 146 ms at p99. The whole-hour p50 and p95 exceeded 10× on this pair. This does not establish repeatability, a hosted speedup or an all-in score.

## Reproduce

Use the runtime's locked dependencies, Node 22.19+ and a quiet host. From `packages/runtime`, launch the short pair sequence or the two sequential hours. Retain the campaign JSON and all private directories until their hashes and offline replay have been verified.

```sh
DOTDO_ARCHIVE_HANDLES=8192 node bench/receipt-pairs.ts --local 30 2 --diagnostics
DOTDO_ARCHIVE_HANDLES=8192 node bench/receipt-pairs.ts --local 3600 2 --diagnostics
DOTDO_ARCHIVE_HANDLES=8192 node bench/receipt-pairs.ts --local 3600 2 --lanes --diagnostics
```

To check recorded summaries from the repository root, run the following commands with the relevant campaign and settled trial directories. The first command requires the matching receipt in the evidence folder. The last two use only the sanitized archive.

```sh
node poc/mutation-parquet/handoff/latency.ts receipt-1797537737311
node poc/mutation-parquet/handoff/release-audit.ts --full
node --test poc/mutation-parquet/handoff/release-audit.test.ts
```

The optional last argument to `latency.ts` selects a private parent directory instead of the OS temporary directory. It requires closed, hash-matched databases and results. If SQLite reader sidecars remain after the process exits, first verify there are no writers, the WAL contains zero bytes and the database already hashes to the sealed receipt. Use a separate private copy of that database and result with their original directory names. Never ignore a nonempty WAL, edit a settled trial or discard a failed arm. The v2 recheck used this separate-copy procedure. Verify the same hash before and after immutable reads.
