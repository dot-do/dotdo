# Verifying the local archive in parallel

Only the local service binding uses these Node workers. Hosted deployments still use the private R2 inbox. The default local reader remains inline. The paired runner sets its lane count explicitly and always grants the same 8,192 retained descriptors to the two implementations. A file descriptor is reusable only after its identity has been checked again.

Every scan starts with a fresh sorted listing of the pinned directory. Two persistent workers split keys by the first hexadecimal digit. Both read and verify every byte assigned to them. Both must acknowledge the expected key sets and byte totals before the second pass checks file identities. The coordinator rejects incomplete replies, changed roots, incomplete barriers, cancellation or expiry. A failure cannot advance the checkpoint. Neither a prior checksum nor a previous worker is proof of current contents.

The service limits admission to four outstanding operations across the two-lane host and enforces a 25-second timeout including queueing. There is one worker pair and one shared handle grant. Switching archive roots retires the pair. Idle retirement follows after three seconds. Close rejects new work and joins any ongoing scans. A failed cleanup or abnormal child exit cannot publish the paired result. The local binding separates integrity, budget and availability failures. The existing Worker maps unsuccessful inventory responses to the generic archive checksum error.

## Trials

Run from `packages/runtime` on Node 22.23.3 after building the sibling packages. Use a quiet machine and ensure the Git revisions contain all measured source files. The old receipt schedule stays in effect, including the periodic managed sweep, fault, retry, independent observer and strict drain.

```sh
node --test --test-concurrency=1 test/archive-lanes.test.ts bench/archive-profile.test.ts
node bench/receipt-pairs.ts --local 30 2 --lanes-only --diagnostics
node bench/receipt-pairs.ts --local 30 2 --lanes --diagnostics
node bench/receipt-pairs.ts --local 3600 2 --lanes --diagnostics
```

The first comparison runs receipt-triggered journal projection, overlapping publication and a shared query session in both arms. Only the archive implementation changes. The second and third comparisons use the one-second checkpoint control and a receipt-driven candidate with parallel inventory. This measures the combined strategy. Distinguish these comparisons whenever reporting a ratio.

Each profile freezes the Worker and 15 host sources, including the dynamically loaded worker entry. The child records completion and settles state before the parent checks the exit code and seals its result. The independent verifier binds each inventory to the actual cut, a monotonic interval, UTC samples and the archived files. A passing arm requires all scans completed, matching hash and stat barriers, no failed or cancelled scans, the original dispatch deadline, freshness and pending bounds, and successful independent recovery. Scan CPU observations include overlapping process work. Peak RSS is sampled for the host process. Avoid double counting CPU or presenting either metric as a Worker bill.

## Isolated short comparison

At 996e1836 the [three alternating pairs](../../../poc/mutation-parquet/handoff/evidence/receipt-1797549457798.json) verified all 360 changes. Each implementation ran 51 scans and reported 1,740 query reads and 1,176 publication PUT attempts. [Commit to authorized result](../../../poc/mutation-parquet/handoff/evidence/latency-1797549457798.json) moved from 32 to 31 ms at p50, 81 to 58 ms at p95, and 548 to 564 ms at p99. Each run's p99 was the maximum of just 60 samples.

| Across three short arms | Inline | Two workers |
|---|---:|---:|
| Files hashed including repeated visits | 841 | 786 |
| Bytes hashed | 1,798,751 | 1,718,250 |
| Total scan wall ms | 65.24 | 207.40 |
| Process CPU during scans, ms | 65.17 | 435.85 |
| Highest sampled process RSS, bytes | 215,908,352 | 251,822,080 |

Small archives expose worker startup overhead. Scans encountered different numbers of files as deliveries overlapped. No isolated p99 win was observed. The combined strategy also changes the number and timing of scans.

## Combined sustained comparison

The [W6 and W7 receipt](../../../poc/mutation-parquet/handoff/evidence/receipt-1797552212037.json) covers 7,200 changes and 7,920 mutation attempts per arm. W6 missed freshness. W7 passed [query latency and recovery](LATENCY.md) through 1,801 compactions. Both matched independent replay.

| Work over the trial | W6 checkpoint | W7 receipt and two workers |
|---|---:|---:|
| Inventories | 3,557 | 1,802 |
| Bytes hashed including repeated visits | 17,535,377,385 | 6,750,944,393 |
| p95 inventory ms | 170.12 | 67.75 |
| Sampled peak host RSS in bytes | 213,532,672 | 261,144,576 |
| Query reads | 128,953 | 71,260 |
| Publication PUT attempts | 33,879 | 46,981 |

Fewer inventories account for part of the benefit. Extra publication attempts, memory use, the order of the two runs and the rejected control limit the comparison. The two-worker contribution in isolation remains uncertain.

The unchanged [W8 and W9 comparison](../../../poc/mutation-parquet/handoff/evidence/receipt-1797560032387.json) passed both arms. Scan p95 was 127.64 → 66.56 ms. Total host scan time fell 242.71 → 63.21 s, including 9.45 s listing, 34.33 s hashing and 19.25 s rechecking identities on W9. Sampled peak host RSS rose 222,576,640 → 273,661,952 bytes. Query reads fell 129,667 → 71,260. Publication PUT attempts rose 34,198 → 46,981.
