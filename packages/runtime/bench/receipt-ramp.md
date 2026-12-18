# Receipt coalescing at increasing local load

The [driver](receipt-ramp.ts) uses [v3](PROTOCOL.md), one owner, one projector, one source shard, checkpointed journal intake, publication overlap and six-probe sessions. The control starts immediately after acknowledgement. Its paired arm waits up to 20 ms from the first pending acknowledgement. The watchdog can supersede that delay. Both use the same frozen Worker bundle, one-second watchdog, independent managed sweep, injected interruption during offers, recovery, drain and [independent verifier](audit-window.ts).

From `packages/runtime`, run `node bench/receipt-ramp.ts --local "$UTC_CUTOFF"` on Node 22.19+ with a future ISO UTC timestamp ending in `Z`. Allow five minutes. Each 12-second trial starts in a new local process and private temporary root. The first line gives the summary path. The driver stops a delay setting after its first failure and alternates pair order across 2, 20, 50 and 100 offers/s. One reverse-order repeat is eligible at the first passing rate above 2/s where delay reduces p99, publication PUT attempts and total publication plus query GETs. The older polling configuration is outside this experiment.

`bench/window.ts --receipt --coalesce 0` and `--receipt --coalesce 20` label the explicit setting in the trial variant. Omitting the flag preserves existing behavior and names.

## Recorded screen

[Aggregate coalescing-1797527764059](coalescing-1797527764059.json) covers all eight trials on Node 22.23.3. All passed independent v3 verification and recovery under continuing offers. Each delay setting verified 2,064 positions. No watchdog or missed tick was recorded. The first four trial revisions report `9a5c7b77`, the last four `66625fe8`. The same compiled bundle served all eight and a static rebuild at `66625fe8` reproduced its SHA-256. The aggregate records code fingerprints and per-trial private database and report hashes.

Times are milliseconds. The merged column counts notifications absorbed by another pending hint. GETs sum completed projection meter reads and query reads. PUT attempts cover completed projection meters. SQL counts owner plus registry rows written.

| Offers/s | Delay | Merged | Cuts | p95 | p99 | Oldest pending | GETs | PUT attempts | SQL rows | HTTP attempts |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 2 | 0 | 0 | 24 | 54 | 553 | 1,064 | 437 | 160 | 297 | 114 |
| 2 | 20 | 0 | 24 | 75 | 564 | 1,569 | 437 | 160 | 297 | 114 |
| 20 | 0 | 1 | 239 | 39 | 60 | 1,073 | 4,536 | 1,577 | 2,551 | 998 |
| 20 | 20 | 0 | 240 | 61 | 86 | 1,053 | 4,541 | 1,567 | 2,553 | 1,001 |
| 50 | 0 | 142 | 458 | 50 | 71 | 1,047 | 8,694 | 3,023 | 5,997 | 2,049 |
| 50 | 20 | 285 | 315 | 60 | 90 | 1,082 | 6,038 | 2,119 | 5,720 | 1,622 |
| 100 | 0 | 809 | 391 | 61 | 77 | 1,049 | 7,706 | 2,692 | 10,780 | 2,510 |
| 100 | 20 | 856 | 344 | 60 | 86 | 1,073 | 6,854 | 2,396 | 10,735 | 2,369 |

**Keep immediate scheduling for latency.** The delay raised p99 in every pair, so none qualified for a repeat. At 50 offers/s it reduced measured GETs by 30.5%, PUT attempts by 29.9% and SQL writes by 4.6% while raising p99 by 19 ms. At 100 offers/s the immediate arm already merged 809 of 1,200 hints. Delay saved about 11% on both object request counters and 0.4% on SQL writes. Archive bytes read were equal within every pair.

These are single short comparisons. The 24-position p99 equals the maximum and includes the injected interruption. Counts exclude interrupted publication work without completed meters. No prices, independent capacity limit or sustained improvement follow from this screen.
