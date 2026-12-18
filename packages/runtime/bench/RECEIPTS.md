# R1 receipt batching at two writes per second

**Keep immediate notification at this load.** A deliberate wait cannot combine the observed ordinary acknowledgements within the candidate’s existing latency range. Keep the single in-flight publisher, pending hint, watchdog, full verification, interruption under continuing offers and strict drain.

The [R1 evidence](../../../poc/mutation-parquet/handoff/evidence/receipt-1797526791156.json) contains three alternating pairs of 30-second local trials with one owner and one projector. Each trial verified 60 writes with six retries. The candidate combines receipt scheduling, one source shard, query sessions, journal intake and overlap. These runs cannot isolate a scheduling effect. From `packages/runtime`, run `node bench/receipt-model.ts` with the six retained private trial directories under the original temporary root. The [analysis](receipt-model.ts) checks each SQLite file against its recorded SHA-256, reads it in read-only mode and prints aggregates. The public summary alone supports the per-trial p99 and request comparisons.

## Delay before a second acknowledgement

Times below are milliseconds. The last two columns apply to adjacent ordinary one-position cuts. Slack measures the minimum gap from logging a verified cut to receiving the next acknowledgement. Pair floor measures the minimum from the first position’s commit timestamp to the second acknowledgement, before doing any publication work.

| Pair | Control p99 | Candidate p50 | Candidate p95 | Candidate p99 | Second worst | Slack | Pair floor |
|---|---:|---:|---:|---:|---:|---:|---:|
| 1 | 2,064 | 31.6 | 55.0 | 548.6 | 60.6 | 433.2 | 499.3 |
| 2 | 2,097 | 34.1 | 71.5 | 573.0 | 74.8 | 416.3 | 488.7 |
| 3 | 2,076 | 31.0 | 58.2 | 545.7 | 67.6 | 429.6 | 497.1 |

All 60 hints triggered polls in every candidate run. No hint merged and no watchdog fired. Each candidate had 58 ordinary singleton cuts, a two-position recovery cut and an empty strict drain. Nearest-rank p99 is the maximum of 60 samples. In every arm that maximum was served by the recovery cut. In a 7,200-position run, 72 samples can exceed nearest-rank p99. Track recovery and oldest pending independently.

Keep arrival times, the failure and repair, and the drain fixed. Holding a ready publisher up to 250 ms would still leave each ordinary callback complete before the next acknowledgement at unchanged service times. A longer hold that actually merges an ordinary pair makes its first position wait at least 488.7 ms. A **100 ms p95 sensitivity threshold** allows only three slower positions per trial. The interruption already uses one. At most two ordinary cuts can be eliminated per trial under that threshold. Even crediting the two largest ordinary publications in full saves just 16 measured PUT attempts per trial. This sensitivity excludes changes to the work of retained cuts, compaction timing and queueing.

## Measured work across 180 verified positions per arm

| Counter | Control | Candidate |
|---|---:|---:|
| Mutation attempts | 198 | 198 |
| Client HTTP attempts | 931 | 813 |
| Publication polls / completed meters | 94 / 91 | 186 / 183 |
| Owner / registry SQL rows written | 1,248 / 944 | 1,257 / 912 |
| Status / history pages | 6 / 87 | 54 / 177 |
| Archive lists / reads / duplicates | 94 / 264 / 70 | 186 / 186 / 4 |
| Archive bytes read | 520,542 | 378,542 |
| Query GETs / bytes | 3,022 / 7,694,237 | 1,740 / 4,187,246 |
| Publication GETs / bytes | 1,652 / 2,895,887 | 1,620 / 2,707,107 |
| Publication PUT attempts / bytes | 851 / 1,989,341 | 1,176 / 2,148,475 |

Publication totals combine coordinator and partition work for completed meters only. The three interrupted polls per arm lack completed meters. Across query and publication counters the candidate saved 1,314 GETs and added 325 PUT attempts. If every attempt had a single unit charge, break-even on these two counters would be 4.04 GETs per PUT. Owner and registry writes together fell only 1.05%. Per-cut SQL attribution is unavailable. HTTP and upstream counters overlap. Billing, retention, failed work, CPU and saturation remain unresolved.

## Falsifier

Pair the same candidate with zero and 20 ms coalescing at 2, 20, 50 and 100 writes/s. Preserve the independent managed sweep deadline, fault and repair protocol, six answers, retry schedule and strict final verification. Record hints arriving during active publication separately from hints merged while idle. At higher pressure the existing single-flight behavior may already absorb bursts. Retain a new batching policy only where repeated matched trials improve latency and priced total work per verified write without growing pending age, audit debt or missed sweeps. Reject any gain explained by incomplete verification.
