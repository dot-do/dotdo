# Private preview scorecard

18 December 2026 · [Release gates](RELEASE.md) · [Recovery and rollback](../../../packages/runtime/RUNBOOK.md) · [Paired score rules](SCORE.md)

**The seven private-preview gates passed. The combined 10× target remains open.** The synthetic Semantics.dev preview was dismantled after verification. Production routes and package releases are unchanged. The [hosted hour](evidence/window-h19.json), [branch trial](evidence/pilot-1797549712849.json) and [read rollback](evidence/pilot-1797550947083.json) used the same compact Worker SHA-256 starting with `2afbb29d`. Each used fresh, isolated resources.

## Performance decisions

| Objective | Verified outcome | Decision |
|---|---|---|
| 10× lower all-in USD per million verified changes | Unknown. [H19](evidence/usage-1797545228064-1797550420958.json) has $0.0211332360788 across seven measured categories for 3,600 changes. Six categories are missing. | No ratio. Preserve the lower-PUT polling option and the [coalescing tradeoff](../../../packages/runtime/bench/receipt-ramp.md). |
| 10× higher sustainable verified throughput | Unknown. Fixed-rate local and hosted windows establish lower bounds only. | No ratio. [Next ramp](../../../packages/runtime/bench/FRONTIER.md#recovery-sets-a-separate-limit) exceeds the current cold archive budget. |
| 10× lower p99 commit to correct authorized query | **10.64×** median of three paired local ratios. The final ten-minute median was 9.37×. Hosted p99 was 19,178 ms without an admitted sustained control. | Local evidence only. Keep the receipt-triggered variant for low latency. No hosted gain or combined score. |
| Additional p50 and p95 measures | **29.66× and 12.38×** median paired local improvements. The final ten-minute medians were 23.43× and 10.88×. | Primary query endpoint. Including managed sink confirmation, p50 / p95 / p99 factors were 1.95× / 1.10× / 1.10×. |

The [three local pairs](../../../packages/runtime/bench/LATENCY.md#three-four-worker-comparisons) used six distinct, independently replayed windows of 3,600 seconds plus 300 seconds each for overhead. Each recorded six authorized answers per cut, 720 retries, compaction and a publication failure during continued writes. The last correct answer in the group sets the read timestamp. The sink still had to confirm every source position. The runner compares an inline checkpoint control with receipt-triggered single-shard journal projection, overlapping writes, a scoped read session and four local archive workers. Normal `dotdo dev` uses strict sync. Do not attribute the whole change to worker count.

| Changes per second including reserve | Offered during load | Accepted | Committed | Sink verified | Queryable | Verified |
|---|---:|---:|---:|---:|---:|---:|
| Local W10–W15, each | 2 | 1.8462 | 1.8462 | 1.8462 | 1.8462 | 1.8462 |
| Hosted compact H19 | 1 | 0.9231 | 0.9231 | 0.9231 | 0.9231 | 0.9231 |

The local candidate reduced query reads 389,013 → 213,780 over all three pairs. Publication PUT attempts rose 102,598 → 140,943 and compactions 2,701 → 5,403. Sampled peak host RSS rose 222.5 → 380.6 MB. The candidate used 173.6 MB of query reads per hour including 97.0 MB of footers. Its ending local R2 data occupied about 89.6 MB versus 73.2 MB for the control. Owner and registry restarts interrupted SQL totals. CPU on the observing process cannot establish billed duration.

H19 confirmed 3,600 positions, 1,446 pinned answers and 61 compactions. Query p50 / p95 / p99 were 11,719 / 18,298 / 19,178 ms. Maximum pending was 51,070 ms and recovery took 18.787 seconds. Query reads totaled 7,277,668 bytes, including 3,788,735 footer bytes. Separate [multi-owner screens](evidence/matrix-1797537250123.json) passed 18/18 cases at 50 offers/s over 20 seconds. At 100 owners and 16 projectors the checkpoint arm's first and repeated point reads both used 39,753 bytes including 1,734 footer bytes. Cache temperature was unknown. The [mixed hour](../../../packages/runtime/bench/mixed.md) tested branch contention, a lagging writer, grant changes, restore, restart and rollback separately.

## What prevents a stronger result

- **Cost.** Worker requests and CPU, DO requests, SQL and R2 storage, and queue operations were unavailable at full scope. Obtain reconciled usage over the same setup, workload, recovery and 24-hour retention boundary before pricing another pair. The 48 serving trials had $16.475436 of summed marginal estimates. [Basin](evidence/analytics-69b2b658b3b793842a63d81d.json) had an additional $0.0004768959 SQL and delivery estimate. Actual invoices are unknown. Three fresh pairs at the current [hourly profile](../../../packages/runtime/preview/ENDURANCE.md) alone would budget $4.404324, excluding screens, higher rates, repeated failures and outstanding retention. More runs with unchanged metering cannot establish the cost ratio.
- **Throughput.** At the next 5/s step the hour needs at least 17,874,000 bytes before duplicates. Live cold intake accepts 16 MiB. The fixed local workload therefore fits fewer than 4.334 verified/s including reserve. The [offline paged rebuild](../../../packages/runtime/bench/PAGED-RECOVERY.md) can exceed the limit. Serving needs a restartable, authenticated page sequence bound to a frozen owner vector, independent gap verification and one conditional publication. Test replacement after a crash between pages before changing admission limits. Then bracket each arm with a passing sustained rate and a failed higher rate.
- **Freshness.** [H17](evidence/window-h17.json) breached the 45-second bound at 53,203 ms. [H18](evidence/window-h18.json) passed its two-minute screen. Both used the fixed 15-second poll. Further work needs a hosted receipt-triggered wakeup experiment with charged requests, retention, idle duration, interruption and the same independent audit. A local filesystem speedup cannot remove the hosted roll interval.
- **Recovery.** Read rollback preserves logging and current owner decisions. Live writable replacement requires each relevant owner cut to fit 1,000 versions and its byte budget. H19's 327 rolls left room for at most 37 replacement versions on a small neighbor. Keep long stress namespaces disposable. A new generation requires an external fence. Recovering the 3,600-position projection did not demonstrate replacement of that owner. Strict commit order requires one owner. Multi-owner reads pin a vector and promotion can require resumable steps.

See [the divergent experiments](../../../docs/brainstorms/2026-12-17-rewrite-scale/SYNTHESIS.md) and [the public edge and transport analysis](../../../docs/brainstorms/2026-12-17-mutation-scale/SYNTHESIS.md). No private data was exposed through public assets, Snippets or a public cache.

## Recheck

From the prepared dotdo root use Node 22.23.3 and the sibling checkout. The first two commands read the committed summaries. The third uses the private retained copies. The last rebuilds both Git revisions in fresh offline temporary directories and requires loopback access.

```sh
node poc/mutation-parquet/handoff/release-audit.ts --full
node --test poc/mutation-parquet/handoff/release-audit.test.ts poc/mutation-parquet/handoff/score.test.ts
node poc/mutation-parquet/handoff/series.ts .cache/dotdo-rewrite-0dcb5d71
node poc/mutation-parquet/handoff/accept.ts
```

For new trials use the [local paired commands](../../../packages/runtime/bench/LATENCY.md#reproduce) and [hosted procedure](../../../packages/runtime/preview/ENDURANCE.md). To revert a read, pin the previous verified commit by scope and query kind, continue ingesting, reconcile the sink and owner vector, compare the live cut, then conditionally clear the flag and verify receipt coverage. [The rollback rehearsal](../../../packages/runtime/preview/ROLLBACK.md) includes the replacement file check and the continued deletion.
