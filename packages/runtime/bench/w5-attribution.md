# Local W4 and W5 timing attribution

**W5 remains rejected.** Its full commit-to-query p99 was 3,609 ms. Five consecutive managed passes account for 78 of its 97 positions at or above 230 ms. At 7,200 positions the nearest-rank p99 can fall below 230 ms only if at most 72 are that late. Resolving this cluster alone would leave the generator, audit age and oldest pending checks to verify afresh.

## Reproduce offline

Use Node 22.23.3 in `packages/runtime`. Supply private, quiescent SQLite snapshots from [W4](../../../poc/mutation-parquet/handoff/evidence/window-w4.json) and [W5](../../../poc/mutation-parquet/handoff/evidence/window-w5.json). Summary JSON alone lacks per-position timings. The tool pins the two SHA-256 values in source, checks the reports and snapshot identities, opens immutable read-only databases and emits only aggregate counts, times and sequence ranges. No network or service startup is required.

```sh
node bench/w5-attribution.ts w4 "$W4_EVIDENCE_SQLITE"
node bench/w5-attribution.ts w5 "$W5_EVIDENCE_SQLITE"
```

The two invocations on 17 December 2026 took about 0.28 and 0.37 seconds wall time, respectively, including digest verification of 49,737,728 and 63,754,240 bytes. Node user plus system CPU was about 0.28 and 0.36 seconds. Both recomputed the recorded p99 across all 7,200 positions.

## Attribution

Each source sequence joins its receipt and first successful observed cut. Latency uses UTC query response minus source commit time. Phase durations use the driver's elapsed clock. Residual is publication wall time less the projection's audit, barrier, commit and reverse meters. It includes archive work, registry calls, checkpoint handling, transport, scheduling and waiting. It cannot isolate SHA-256, JSON, filesystem or CPU time. A managed cut includes strict drain. W4 polled every second. W5 used receipt-triggered publication with periodic managed confirmation.

| Group | Successful cuts | Positions | p99 ms | ≥230 ms | Median residual per cut, ms |
|---|---:|---:|---:|---:|---:|
| W4 | 3,562 | 7,200 | 2,333 | 7,194 | 102.30 |
| W5 | 7,126 | 7,200 | 3,609 | 97 | 5.34 |
| W5 journal only | 5,341 | 5,342 | 60 | 4 | 4.47 |
| W5 managed | 1,785 | 1,858 | 16,108 | 93 | 85.09 |

The highest summed residual over any five consecutive W5 cuts occurs at cuts 6,365–6,369, covering positions 6,366–6,443. Residuals were 5,674, 7,461, 8,898, 13,619 and 699 ms. Across the other 47 managed cuts within 50 files either side of that inventory range, the median was 133 ms and the maximum 703 ms. During the longest publication, 27 mutation replies and 81 driver clock samples arrived with a maximum sample gap of 654 ms. That rules out one uninterrupted 13-second driver pause. The longest post-publication query phase in W5 was 93.16 ms.

For 77 late W5 positions the reply arrived at least 230 ms before the previous cut finished recording. Even subtracting each managed cut's entire residual while freezing subsequent start times leaves a diagnostic p99 of 691 ms. This arithmetic cannot simulate changes in the queue. The 176 ms p99 outside the selected cluster describes concentration only. All positions count toward the verdict.

## Archive growth and a falsifier

Use the prior cut's cumulative first-observed object count as a proxy for inventory size. W5 managed residual medians across successive 500-file bands were 33, 49, 67, 81, 91, 108, 125 and 133 ms. W4 rose from 34 to 127 ms by the 3,000-file band and peaked at 274 ms in the 4,000-file band before falling to 171 ms in the next. Growth consumes latency budget, but file count alone cannot explain the burst.

One full pass per successful managed cut at those prior sizes implies about 3.32 million W5 member checks and 6.79 GB of hashes' input, plus 246 MB of list JSON and 498 MB per serialization of all checkpoint pairs accumulated over the run. W4 equivalents are 9.01 million, 17.85 GB, 667 MB and 1.35 GB. These estimates use 71-byte names, a JSON array of names and an array of repeated name pairs. Actual scan membership, repair passes, skipped saves, metadata, observer work and service I/O can differ. They are workload estimates only.

A useful next comparison would timestamp inventory, checkpoint parsing and saving, and the serialized publication queue independently. Reject the inventory explanation if the next long residual lies outside those spans. If scans dominate, test read-only verification at a frozen vector alongside receipt publication, retaining one publishing writer and requiring exact proof before managed acknowledgement. Keep the audit deadline, injected interruption, strict drain and every query check in both arms. No such change or trial is included here.
