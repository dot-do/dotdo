# Local archive packing screen

17 December 2026 · Node 22.23.3 · macOS arm64 · Private local synthetic data only

**Keep this experiment separate from W4/W5 and the runtime.** Packing cut
median inventory time by 46–56 ms on the two full-hour fixtures. The 128-member
layout saved only 2–3 ms more than the 32-member layout per scan. Looking up 24
individual members in that larger layout required 140–147 times the original
body bytes. No measured end-to-end gain follows. These tests change neither
the archive contract nor any trial code.

## Source and reproduction

Use the runtime package with the two original temporary evidence directories
still available to the local operator. Allow descriptor headroom above 8,192
and run one command at a time.

```sh
node --test bench/packs.test.ts
DOTDO_ARCHIVE_HANDLES=8192 node bench/packs-screen.ts --local w2
DOTDO_ARCHIVE_HANDLES=8192 nice -n 15 node bench/packs-screen.ts --local w3
```

The [runner](packs-screen.ts) matches one directory under the system temp
root to each ID in [W2](../../../poc/mutation-parquet/handoff/evidence/window-w2.json)
or [W3](../../../poc/mutation-parquet/handoff/evidence/window-w3.json).
It checks the entire SQLite byte count and SHA-256 against the public summary
before opening an immutable read-only connection. A missing fixture or any
fingerprint mismatch stops the experiment. The original local archive
directories were already gone. Every NDJSON member was reconstructed from
the actual stored canonical UTF-8 journal strings, with its final newline,
using a contiguous interval of at most 100 positions. Every resulting length
and SHA-256 had to match the original object table. The separate
[physical verifier](packs-verify.ts) compares all member slices byte for byte
against those reconstructed originals, independently of the pack reader.
No raw business records or credentials are written to Git.

| Run | Unique versions | Positions with duplicates | Logical objects | Raw bytes | SQLite evidence SHA-256 |
|---|---:|---:|---:|---:|---|
| W2 | 7,200 | 9711 | 5061 | 9996901 | `1a7d80a78cb3ce19ba56f7344634d6c02b98fc932a74b70d02d3e470ebbcbd9d` |
| W3 | 7,200 | 9753 | 5082 | 10038926 | `1fd16a8d58c29aa2feb95cd06b7c89d1a818b951e12339c16293445d9f0edbf7` |

Each screen took about 7.5 seconds, including deliberately paced preparation
and cleanup on a shared laptop. W2 ran at ordinary priority because the
sandbox declined the priority change. W3 ran at reduced priority. Within
each fixture all arms shared the same process and scheduling priority.
The setup creates separate disposable directories in original first-seen
order with key as tie-breaker. It never alters the retained SQLite data.

## What was measured

The control invokes the [existing service](../src/archive.ts) with
`DOTDO_ARCHIVE_HANDLES=8192`, matching the W4/W5 setting. The candidate
[packer](packs.ts) writes complete groups of 32 or 128 members, capped at
1 MiB of original data per group. A partial final group stays loose.
The physical file contains a bounded versioned length table and the exact
concatenated member bytes. The name authenticates the full frame against
its SHA-256. A separately trusted hash of the sorted logical keys guards
against removal or substitution. Neither checksum is a signature.

An inventory recomputes every member SHA-256, even inside each pack, and
the candidate also recomputes every outer digest. Both arms check file
identities again and serialize and consume the same sorted JSON key list.
The candidate checks a second physical listing and the logical-set digest.
Every lookup reads and validates the containing file before returning the
original member. There is no payload cache. The control uses asynchronous
file reads for individual lookups. The candidate uses synchronous local reads.
These operations include JavaScript scheduling overhead and can block other
handlers. Reported bytes count body bytes opened by the reader. Actual device I/O
and provider billing were outside the measurement.

The first inventory follows construction and independent verification, so
filesystem caches may already be warm. Three more rounds rotate the order
from control/32/128 to 32/128/control and 128/control/32. Each pass also
probes the same 24 evenly spaced positions in sorted logical key order.
Values below are medians of those three subsequent observations. CPU is
process user plus system time over threads. The final columns cover all
24 lookups. There is no overlapping Worker or projection in this process.

| Fixture | Width | Physical files | Stored bytes | First inventory ms | Warm inventory ms | Inventory CPU ms | Lookup ms | Lookup CPU ms | Lookup bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| W2 | Loose | 5061 | 9996901 | 197.599 | 81.196 | 99.39 | 3.086 | 3.661 | 42558 |
| W2 | 32 | 163 | 10407062 | 31.493 | 28.032 | 28.38 | 3.77 | 4.12 | 1583403 |
| W2 | 128 | 108 | 10401166 | 23.222 | 25.051 | 25.3 | 10.499 | 10.792 | 6275986 |
| W3 | Loose | 5082 | 10038926 | 178.959 | 75.836 | 75.357 | 5.428 | 7.748 | 42939 |
| W3 | 32 | 184 | 10449074 | 38.351 | 29.634 | 29.384 | 3.97 | 3.996 | 1552682 |
| W3 | 128 | 129 | 10443180 | 25.859 | 27.614 | 27.73 | 10.398 | 10.858 | 6008384 |

| Fixture | Width | Full packs | Loose tail | Seal wall ms | Seal CPU ms | Three subsequent inventory wall times ms |
|---|---:|---:|---:|---:|---:|---|
| W2 | Loose | 0 | 5061 | — | — | 81.196, 79.893, 87.585 |
| W2 | 32 | 158 | 5 | 1664.306 | 278.152 | 32.237, 28.032, 27.211 |
| W2 | 128 | 39 | 69 | 461.044 | 103.735 | 22.039, 25.051, 35.767 |
| W3 | Loose | 0 | 5082 | — | — | 78.821, 75.836, 74.953 |
| W3 | 32 | 158 | 26 | 1733.046 | 300.252 | 29.599, 30.998, 29.634 |
| W3 | 128 | 39 | 90 | 424.591 | 97.036 | 27.614, 28.38, 23.969 |

The extra pack headers cost about 4% on disk. Total seal time includes
building and hashing the frame, syncing the temporary file, linking without
replacement, syncing the directory and rereading the result. Fixture
construction uses already reconstructed bytes. It excludes the initial
durable delivery of loose files, source rereads during online packing, routing,
observer integration and safe retirement of old copies. The loose control's
fixture creation is also outside inventory timing.

## Failure coverage and limitations

[Five tests](packs.test.ts) exercise interrupted publication after file sync
and after linking, same-byte retries, duplicate physical copies, loose-to-pack
restart, unchanged logical reads, absent packs, same-size backdated corruption,
a modified body under a new outer checksum, invalid counts and duplicate IDs,
malformed frames and concurrent removal. Incomplete private temp names stay
invisible. Only newly created disposable test directories simulate retiring
loose copies. This is a static experiment with first-seen membership supplied
externally. It has no production migration, live pack scheduler or authority to
remove source files.

At 5/s an hour requires 18,000 changes. W2 and W3 each reported 7,409,156
version bytes over 7,200 changes. At the same mean row size, adding the
NDJSON delimiter gives about **17.68 MiB even with no duplicates**. Observed
delivery duplication would put that projection near 24 MiB. Packing preserves
raw bytes, so the 16 MiB cold limit still blocks a single full decode.
Logical inventory size still grows with each delivery and retains the 8,192
member limit here. More owners can create more files at the same offered
rate. Projector count cannot eliminate source inventory work.

W4/W5 run at 2/s with retained descriptors. Their frozen inputs and drivers
must stay unchanged. W2/W3 p99 was 3,488/3,358 ms against 2,500 ms. A
late-inventory median saving cannot by itself explain or correct those
outliers. The receipt-triggered design also bypasses full inventory on
journal-only polls. This screen measures no change to compaction, independent
receipt matching, first-correct-read latency, sustained capacity or cost.

Integration would require at least three independently verified changes.

1. Serialize publication, stable reads and retirement across crashes and
   competing clients. Protect a durable trusted manifest and support portable
   fallback to the original member boundaries and hashes.
2. Adapt the independent raw observer to discover logical members without
   trusting the candidate's reader. Preserve per-owner first-seen evidence
   across mixed-scope packs, duplicates and delayed deliveries.
3. Support bounded checkpoint and recovery inventories beyond one cold pass.
   Independently verify every page against the same frozen owner vector,
   reject gaps and conflicts, and publish once. Keep every decode budget
   and the existing single-pass refusal until a separate protocol passes
   review. Receipt evidence cannot replace journal payloads.

If future end-to-end phase data justify another test, first try 32-member
packs with direct reads for the loose tail. Require matched sustained
controls, CPU and bytes for packing and verification, a recovery rehearsal
and all authorization and freshness checks before adoption.
