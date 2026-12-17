# Mixed-operation publication drill

Run from `packages/runtime` on Node 22.19+ with built sibling packages and local loopback. [The drill](mixed.ts) accepts a single fixed rate of one hot mutation per second. The optional duration is an integer between 20 and 3,600 seconds. It starts a fresh private Miniflare deployment on temporary disk, uses one workerd runtime at a time and removes its state after shutdown. The JSON output contains the local Worker hash, per-offer monotonic timings, hot receipt digests, cut hashes, bound checks and stage witnesses. Preserve stdout to retain a run.

```sh
node --test bench/mixed.test.ts
node bench/mixed.ts --local 20
```

## What is checked

A controller holds each of eight states open until a newly scheduled hot write is accepted and a six-probe session at an explicit cut covers it. Each witness binds the stage, timing, receipt digest and covered position to the cold or warm query evidence. [Transcript tests](mixed.test.ts) reject missing or reordered stages, an older offer, a mismatched receipt, inadequate coverage or a late cut.

* Reuse [the branch rehearsal](../preview/branches.ts) over separate catalog spaces on the same runtime. Hold a planned fork through a hot write. Require a rejected conflict and explicit source decision. Lose the first committed promotion reply, observe another write before replay, prove the identical receipt and undo the promotion.
* Interrupt catalog recovery after publication and before activation. Default reads stay blocked through an advancing hot cut. An earlier pin remains readable. Resume the original restore, reject the old generation and retry the new one.
* Withhold one delivered local NDJSON object for the second writer in the hot namespace. Its later mutation is visible in storage. Strict sync refuses the hole. The first writer advances while the second retains its exact previous position, two pending changes and an unsatisfied receipt fence. Restore the object and compact the recovered prefix.
* Pin only incoming queries to a prior heat cut and continue logging. A stale compare-and-swap and a reader attempting to change the flag must fail. Require the historical incoming answer, a current point answer and rejection of a freshness fence on the old pin. Clear the flag by its expected value and verify the current answer.
* Reopen the same persistent store with a narrower grant for the same token. Both a current catalog read and a previously successful mixed historical session must now fail. Require the rollback flag to survive restart. Reopen with the original grant and reproduce the earlier two-scope answer exactly. The review branch stays private.

The hot stream and delayed writer share one two-owner vector. The branch, contention and restore scenarios run on separate catalog scopes in the same Worker. Each heat cut compares all six [standard probes](driver.ts) with independent journal replay at every supplied owner position. Final checks match every hot and delayed receipt, all active source heads and every raw NDJSON delivery including the retired generation.

## Initial local screen

Node 22.23.3, 20 seconds, Worker SHA-256 `79313f46b0648ac87ad6fb202dda979b782177adc5b43d5363a3b8819d61a825`. Both offline tests and the runtime type check passed. The table shows elapsed monotonic milliseconds, hot sequence and an abbreviated source commit. The verified column includes the receipt check after the pinned session.

| State | Entered | Hot seq | Acknowledged | Verified | Commit prefix |
|---|---:|---:|---:|---:|---|
| fork | 134 | 2 | 1013 | 1067 | `2e3c5fa3` |
| conflict | 1294 | 3 | 2008 | 2071 | `7959723f` |
| lost-reply | 2130 | 4 | 3004 | 3073 | `67edd82c` |
| restore-fence | 3400 | 5 | 4005 | 4053 | `ac6f48a8` |
| source-gap | 5068 | 7 | 6004 | 6052 | `84e43903` |
| rollback | 10061 | 12 | 11005 | 11057 | `433aed8b` |
| revoked | 11213 | 13 | 12008 | 12078 | `13d23144` |
| regranted | 15247 | 17 | 16010 | 16091 | `90dd0e97` |

All 20 hot mutations, three second-writer changes and 16 catalog versions were present in 34 archive objects totaling 29,803 bytes, plus one duplicate delivery within those files. Thirteen hot cuts and nine catalog cuts passed. During the missing interval the verified vector was 7 / 1 with one uncovered reverse file. Recovery reached 7 / 3 and zero uncovered files. Both policy replacements ran between offers and took 123 and 152 ms. Maximum scheduled-to-dispatched slip was 2.31 ms. The observer recorded 336 client calls and 200 MiB peak sampled process RSS.

## Bounds and interpretation

The offer clock continues through serial Worker replacement. Dispatch waits behind an active replacement or the previous mutation. Reject dispatch slip over two seconds or dispatch-to-verified age over ten seconds. During quiet periods the controller checks for new work at most four seconds apart before accounting for verification time. This lower polling frequency limits the drill’s load. Dispatch-to-first-verified-session p50 / p95 / p99 were 1,042 / 3,043 / 3,052 ms. This run does **not** establish the [v3 sustained gate](PROTOCOL.md), capacity, pricing, or a 2,500 ms p99.

The drill limits the run to 3,600 hot writes, 24,000 loopback requests, 8,192 archive files and 32 MiB of audited archive bytes. It checks for 2 GiB free before setup and checks 512 MiB observer RSS at request boundaries. The grant expires 60 seconds after the configured duration from setup. The local workerd process uses additional memory. Use an isolated slot when measuring latency or comparing runs.

## Recorded hour with shared archive preflight

The [recorder](mixed-hour.ts) writes a plan, private transcript and summary in a fresh temporary directory. It prints the directory first, then progress and the final result. The [sanitized evidence](mixed-3600.json) retains both run digests, eight witness intervals per run, restart timing, counters and decisions. Both used the same Worker, including the shared archive drain requirement and strict compression decoder. Neither run required a scheduling exception. All contacts were local.

```sh
DOTDO_ARCHIVE_HANDLES=8192 node bench/mixed-hour.ts --local 20
DOTDO_ARCHIVE_HANDLES=8192 node bench/mixed-hour.ts --local 3600
```

The handle setting caps descriptor reuse. File contents and identities are checked on each inventory scan. Times below are milliseconds, including all measured dispatch delays. Each run also verified nine catalog cuts and two serial restarts.

| Duration | Hot writes | Hot cuts | Archive versions / duplicates | Calls | Maximum dispatch slip | Dispatch to verified p50 / p95 / p99 / max |
|---|---:|---:|---:|---:|---:|---:|
| 20 s | 20 | 13 | 39 / 0 | 336 | 2.65 | 94 / 3,051 / 3,052 / 3,052 |
| 3,600 s | 3,600 | 873 | 3,619 / 8 | 6,496 | 120.37 | 2,235 / 4,117 / 4,475 / 6,170 |

The hour ran from 17:31:43 to 18:31:44 UTC on 17 December 2026 alongside other local trials. The lagging cut covered 902 / 1 and retained one reverse file to reconcile. The final cut covered 3,600 / 3 with zero reverse tail. The archive contained 2,399 files and 2,564,075 bytes. Peak sampled observer RSS was 204,570,624 bytes. The 911,143-byte private transcript has SHA-256 `9847798315f0007005551fa611a75fe0ba037149052bc5b83ab6c4d33869f57a`.

**The hour passed the mixed correctness drill.** Dispatch-to-verified p99 exceeded 2,500 ms. This endpoint includes observer work and a different polling cadence. It cannot establish the v3 commit-to-query latency gate, billed cost or sustainable capacity.
