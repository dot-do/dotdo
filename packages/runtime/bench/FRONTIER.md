# Which performance claims survive the evidence?

**No 10× objective is established.** No matched all-in price or independently bracketed hour capacity exists. The best short hosted p99 comparison is 7.87× against a rejected control. Combining different rates, clocks or topologies cannot establish a simultaneous gain under the [score rules](../../../poc/mutation-parquet/handoff/SCORE.md).

Run `node bench/frontier.ts` from `packages/runtime` on Node 22.23.3. The [calculation](frontier.ts) reads checked-in summaries offline. All dollar figures below normalize to one million unique verified changes at the [December marginal rates](COSTS.md). Actual incremental invoice charges can be zero within allowances.

## Admitted workloads

The [compact hosted hour](../../../poc/mutation-parquet/handoff/evidence/window-h19.json) on one owner and one projector is the sustained private-preview observation. All 3,600 positions were accepted, committed, independently recovered from the sink, queryable and verified. Each stage averaged 0.9231/s including reserve. Commit to first authorized result was 11,719 / 18,298 / 19,178 ms at p50 / p95 / p99. Oldest pending was 51,070 ms and publication recovered during load after 18.787 s. The managed sink trailed the journal path, with p99 40,973 ms. All 61 compactions, duplicate deliveries and final replay are retained.

The paired two-minute [H17](../../../poc/mutation-parquet/handoff/evidence/window-h17.json) and [H18](../../../poc/mutation-parquet/handoff/evidence/window-h18.json) used the same controller and application sources. Control p99 of 53,203 ms failed the 45,000 ms bound. Compact p99 of 34,381 ms passed. Neither is a qualifying hour control. The [hour's available meters](../../../poc/mutation-parquet/handoff/evidence/usage-1797545228064-1797550420958.json) yield $0.0211332360788 for seven categories. They omit six categories including Worker CPU, Worker and DO requests, storage and queue activity. A [54-minute live reading](../../../poc/mutation-parquet/handoff/evidence/live-1797545228064.json) overlaps the other observations. The price and capacity ratios remain unknown.

Local W4 admitted 7,200 verified changes in 3,900 seconds including reserve (1.846/s). W5 failed the scheduling and freshness checks even though it replayed all 7,200. W6 missed both local freshness limits. W7 passed at 1.846/s including reserve with a 35 / 110 / 136 ms commit-to-query distribution. The paired control failed, so none of the resulting local ratios qualifies. Both arms passed on the unchanged W8/W9 repeat. At matched load, the first authorized query improved 29.71× at p50, 10.90× at p95 and 9.44× at p99. Both sustained 1.846/s including reserve, a fixed-rate lower bound. See [the distribution](LATENCY.md) and [the archive experiment](ARCHIVE-LANES.md). Raised load would cross the present cold-scan bound. The offline [paged rebuild](PAGED-RECOVERY.md) does not increase the serving limits.

## Required work and partial prices

For complete 20-position cycles in the unbatched, single-owner [window workload](PROTOCOL.md), the [owner](../../../../primitives.org.ai/packages/digital-objects/src/durable-worker.ts) writes one journal row, one document pointer and 6/5 link changes per mutation. Each five-phase cycle adds two links, removes one, restores it and removes both. Including retries, 1.1 successful [mutation requests](../src/worker.ts) per change each require four DO calls (resolve, writable, mutate, observe) and at least one [registry observation write](../src/registry.ts).

The resulting floor is **$5.29** from `1 + 1 + 1.2 + 1.1 + 1.1 × (0.30 + 4 × 0.15)`. Counting both unique journal index writes gives **$7.29**. S8 recorded 193 SQL writes for 20 changes. Replacing the structural SQL term with those cursor counts gives **$10.64** including minimum mutation calls. With that work unchanged, 10× would require a matched control costing at least **$106.40**. No retained total verifies that condition. CPU, duration, storage, delivery, verification, failures and recovery add costs. These floors apply to this implementation and rate model.

| [Hosted screens](../../../poc/mutation-parquet/handoff/RELEASE.md) at 2/s, 20 changes each | Verified/s including drain | p99 ms | Common scoped USD |
|---|---:|---:|---:|
| [S6 full managed](../../../poc/mutation-parquet/handoff/evidence/usage-1797526950976-1797528643759.json) | 0.314 | 55,291 | 15.99 |
| [S7 journal](../../../poc/mutation-parquet/handoff/evidence/usage-1797527089096-1797528670768.json) | 0.293 | 49,197 | 14.05 |
| [S8 journal, single shard, overlap and sessions](../../../poc/mutation-parquet/handoff/evidence/usage-1797527228229-1797528689383.json) | 0.357 | 7,022 | 10.85 |

Only S8 passed. S7 had a timeout and incomplete SQL continuity. Common scoped figures cover sampled R2 A/B successes and JSON volume only. The 1.47× subtotal ratio omits unknown dimensions. S8 spent 39.436 of 56.040 seconds draining. Even subtracting all 4.116 seconds of compact-request time at fixed other timings gives only 1.079× throughput.

**Transport and topology vary independently.** In the [earlier hosted trio](../../../poc/mutation-parquet/handoff/STATE.md#campaign-log), full, direct-copy and sealed delivery produced p99 of 46,052, 17,186 and 39,318 ms at the same 2/s. Direct copy cut latency but verified 0.355/s versus 0.364/s including drain. [Local owner batching](BATCH.md) cut public calls 220→70 at one owner and 440→240 at ten. At 100 owners and 200/s all 1,100 calls remained and both arms failed. Keep these campaigns separate.

## Local tradeoffs

- [R1](RECEIPTS.md) combined receipt scheduling, journal intake, one shard, sessions and overlap. Three 30-second pairs improved median p99 from 2,076 to 549 ms. Compactions rose from 26 to 48, PUT attempts from 851 to 1,176. Weighting each HTTP attempt, SQL write, publication/query read and publication PUT attempt by $0.30, $1, $0.36 and $4.50 per million respectively raises this partial proxy from **$44.35 to $49.53**. Attempts can collide and interrupted work lacks complete meters.
- [Coalescing](receipt-ramp.md) isolates a 20 ms delay. At 50/s the proxy falls **$38.91 to $29.86** while p99 rises 71 to 90 ms. If those attempts are charged and omitted costs are equal and nonnegative, the full saving factor cannot exceed 1.304×. At 100/s the proxy falls **$22.02 to $20.58** while p99 rises 77 to 86 ms. Both arms verified over 92/s including drain in that 12-second screen. These screens do not establish an upper capacity bracket.
- [W1](../../../poc/mutation-parquet/handoff/evidence/window-w1.json), [W2](../../../poc/mutation-parquet/handoff/evidence/window-w2.json) and [W3](../../../poc/mutation-parquet/handoff/evidence/window-w3.json) each replayed 7,200 changes over an hour. All failed clock and freshness admission. W2→W3 changed shard count and sessions together. Query reads fell 128,297→35,298 while SQL writes stayed at about 87k, compactions at 887→889 and observer CPU at 1,376→1,393 seconds. Worker CPU remains unknown. The [mixed drill](mixed.md) checked concurrent faults with a second writer and separate catalog scopes. Its 3,052 ms dispatch p99 uses a different endpoint.

## Recovery sets a separate limit

A [local inventory](ARCHIVE.md) still hashes every byte. At 4,096 files retained handles cut first-scan wall time from 149 to 123 ms and warm medians from 110 to 55 ms wall and 354 to 53 ms process CPU. W3 ended with 5,082 files and 10.04 MB. Checkpoints can skip payloads during steady intake.

A [cold scan](../src/intake.ts) has 16 MiB. Even minimizing numeric widths, one local 20-position block needs 19,860 bytes before duplicates. At 5/s an hour requires ≥17,874,000 bytes. A single cold-readable archive therefore fits at most 16,899 positions, under 4.334 verified/s including the 300-second reserve. The [hosted profile](../preview/ENDURANCE.md) fixes 1/s, at most 0.9231 verified/s including reserve.

Fresh projection replay cannot prove [writable restoration](../src/restore.ts). Current and selected owner heads must each fit 1,000 rows. The [hosted preflight](../src/restore-archive.ts) also reserves five files per selected row, leaving room for just 22 at 400 existing files. Prioritize bounded, authenticated archive paging and restore before raising the ramp. Retain source-chain validation, interruption, six authorized reads, independent replay and identical pricing coverage in both arms.
