# Public owner batch screen

The experiment asks whether commands already available to the same client can share an authenticated request and SQLite transaction without losing time in the queue. The one-owner and ten-owner samples saved public calls. At 100 owners no commands coalesced within the 55 ms window. Keep the feature opt-in and prefer an immediate single write when the next eligible command is unlikely to arrive in time.

## Reproduce locally

From the runtime package, use Node 22.19 or newer. Each command runs one local workerd at a time, closes it and removes its temporary state before starting another. There are no account credentials or provider network requests. A rejected pair exits nonzero.

```sh
npm run typecheck
node bench/batch.ts --run --batch-first
node bench/batch.ts --run --owners 100 --half-rate --batch-first
```

Use `--owners 1`, `10` or `100` to isolate a profile. Omit `--batch-first` to reverse order. `--half-rate` preserves the number of offered changes by doubling the offer window. `--age-ms` accepts 1 through 100. Defaults are 80, 200 and 200 changes/s for 2.5, 2 and 5 seconds respectively. Each arm expires after 20 seconds. The tool prints private temporary paths for gzip JSON reports with the bundle hash, dispatches, receipts, telemetry snapshots, observed cuts, archive checks and timings. Keep these files private.

Both arms use a freshly initialized SQLite roster, the same compiled Worker, scan intake, local immutable archive, a single local projector and 500 ms publication cadence. Only the batch arm sets `Definition.batch` and submits `owner.mutateBatch(commands,1)`. Both use the same open-loop [driver](driver.ts) with its create, update, unlink, relink and delete phases. The generator releases writes independently of prior responses except for same-key dependencies. Each tenth action, starting with action zero, must replay through an additional public call. Replays never count as unique commits.

The admission queue receives only released commands and groups only one owner at a time. It flushes when all eligible slots are ready or on its age timer. The driver's same-record dependencies limit simultaneous eligibility to four commands with one owner and two with ten or 100. This screen never preloads future arrivals or illustrates the full 64-command primitive ceiling. Replays are immediate singleton calls. Timers can slip, so the screen also checks the actual time to dispatch.

## Verification and timing

The driver independently verifies immutable positions, chain digests, command receipts, all stored sink records and the complete cut vector. It compares six pinned query answers with independently replayed state on every observed cut. The suite includes access denial, two graph directions, typed predicates, point reads, reverse lag, compaction and a final shadow check. All owner delivery, audit and publication positions must reach the committed head. The [counter guide](../TELEMETRY.md) describes capture and wake discontinuities.

- **Commit p99** starts at the immutable row's transaction timestamp and ends when the first covering cut's last checked answer arrived. The local freshness threshold is 2,500 ms.
- **Arrival p99** starts at each scheduled arrival and includes the generator, dependency and admission queues.
- **Group p99** starts at the earliest scheduled arrival in each initial wire request. It ends at the later of all covered query responses and the independent observation of the backing sink bytes. A singleton has the same start as its individual arrival.
- A pass also requires the full planned offer, zero ending debt, pending age at most 5,000 ms, actual dispatch within 250 ms of schedule and continuous owner and registry samples. A complete but slow result still fails.

## Observations

The first six rows are suite `batch-1797523951894-55903b22` using bundle `8add1c3b720e`. The final pair is `batch-1797524058863-9cf07408` using bundle `89931bf4cdd4`. Both used driver `fb6ea6380a35`. Each comparison is confined to its own pair. Each arm in the table verified every offered unique change. Times are milliseconds. Public write calls include replay.

| Owners | Offered/s | Mode | Verified | Write calls | Mean initial group | Commit p99 | Arrival p99 | Group p99 | Pass |
| ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 1 | 80 | Single | 200 | 220 | 1 | 553 | 556 | 557 | Yes |
| 1 | 80 | Batch | 200 | 70 | 4 | 526 | 554 | 575 | Yes |
| 10 | 200 | Single | 400 | 440 | 1 | 642 | 652 | 653 | Yes |
| 10 | 200 | Batch | 400 | 240 | 2 | 574 | 626 | 633 | Yes |
| 100 | 200 | Single | 1,000 | 1,100 | 1 | 3,128 | 3,211 | 3,211 | No |
| 100 | 200 | Batch | 1,000 | 1,100 | 1 | 3,460 | 3,601 | 3,601 | No |
| 100 | 100 | Single | 1,000 | 1,100 | 1 | 10,525 | 10,767 | 10,837 | No |
| 100 | 100 | Batch | 1,000 | 1,100 | 1 | 1,530 | 1,677 | 1,677 | Yes |

At one owner, the batch arm reduced registry cursor writes from 459 to 162. Owner writes went from 1,056 to 1,058. At ten owners the corresponding counts were 1,106 to 693 and 2,211 to 2,218. The workload ordinarily groups different document keys. The full journal, unique receipt indexes and document pointers still need writes.

At 100 owners and 200/s, both arms missed seven publication ticks. The longest publication took 1,523 ms for singles and 1,721 ms for batches. At 100/s the single arm had one 8,827 ms stall, missed 22 ticks, exceeded the pending-age bound and experienced same-key queue slip. The alternate arm missed five ticks. No request contained two new commands in either profile. A latency difference here cannot be attributed to shared transactions.

A prior lower-rate attempt `batch-1797524017867-e82b6f3e` was excluded. Its second arm stopped at 921 offered changes and the diagnostics incorrectly expected 92.1 retries. The driver schedules 93 for that partial offer. The screen now preserves rejected evidence and requires all planned changes to pass. Workerd also emitted alarm rescheduling warnings under overlap. The complete samples above passed independent receipt, history, sink and final-debt checks.

The benchmark is a short local admission test. No hosted billing, sustained capacity bracket or hour-long verification was attempted here. To disable batching, turn off `Definition.batch` and retain the same receipt keys for outstanding requests. Never split a failed atomic request into multiple independent commits automatically.
