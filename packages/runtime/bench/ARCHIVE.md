# Local checkpoint inventory

The archive keeps one plain NDJSON file per delivery. Each name is the SHA-256
of its exact UTF-8 bytes followed by `.ndjson`. Local publication requires a
filesystem supporting hard links and directory fsync. The service writes and
syncs a private temporary file, links it into the directory without replacing
any file, unlinks the temporary name, syncs the directory and reads the file
back before replying. A duplicate delivery must match byte for byte. A crash
can leave an ignored `.tmp` entry, an already linked batch, or both. Retrying
the same delivery is safe. Retain any suspect files for investigation.

Each inventory lists up to 8,192 content names and recomputes every SHA-256.
It reads through small, reusable buffers and yields between pages. A second
pass checks that every path still points to the observed file, comparing
device, inode, size and nanosecond birth, modification and change times.
Replacement with a different same-size payload and a backdated timestamp
still fails the hash. A prior name missing at discovery invalidates the
checkpoint in `src/checkpoint.ts`. A file disappearing mid-scan fails that
inventory. New deliveries after discovery wait for the next cut. This assumes
a private local filesystem. Concurrent reconfiguration of the archive root,
a malicious filesystem, or changes after the observation are outside this
check. Protect the directory and confirm against authoritative history
before repairing corruption. The next inventory always re-reads the bytes.

## Opt in

Set `DOTDO_ARCHIVE_HANDLES` to an integer from 1 to 8,192 when starting a
local process. It bounds retained read-only file descriptors for that archive.
The module also caps total retained descriptors across services at 8,192.
Set it below available descriptor headroom. Changed identities reopen, excess
files use temporary handles, and EMFILE or ENFILE shrinks an existing cache.
Three seconds of inactivity closes retained handles. Closing a service and
opening a new one within that time can temporarily retain the old handles.
Restart with the variable unset or zero to disable retention. This is the
default. Both modes use identical checks. There is no storage migration.

From `packages/runtime` on Node 22.23.3 run

```sh
DOTDO_ARCHIVE_HANDLES=32 node --test --test-concurrency=1 test/archive.test.ts test/advance.test.ts test/replay.test.ts
DOTDO_ARCHIVE_HANDLES=8192 node bench/archive.ts
```

## Local screen, 2026-12-17 16:35 UTC

macOS arm64, Node 22.23.3. Each size uses its own temporary directory and
one canonical journal row per file. Both arms receive exactly the same
files. The control reproduces the 4093a0b4 inventory, opening twelve files
concurrently via `readFile`. The candidate enables retained descriptors.
Measurements include listing, all byte reads, hashing, response encoding
and decoding. The returned sorted keys must equal the generated list.
The first observation starts with no retained handles. The OS file cache
can already be warm from setup. Four subsequent pairs alternate arm order.

| Files | Bytes per scan | Arm | First wall ms | Warm median wall ms | Warm median process CPU ms |
|---:|---:|---|---:|---:|---:|
| 1,024 | 864,004 | Control | 43.28 | 61.34 | 182.25 |
| 1,024 | 864,004 | Candidate | 37.73 | 20.13 | 22.79 |
| 4,096 | 3,465,988 | Control | 148.72 | 109.90 | 354.09 |
| 4,096 | 3,465,988 | Candidate | 122.93 | 54.50 | 53.48 |

Raw paired observations in milliseconds, in execution order within each row

| Files | Pair | Control wall / CPU | Candidate wall / CPU |
|---:|---:|---:|---:|
| 1,024 | 1 | 63.69 / 163.006 | 27.43 / 26.120 |
| 1,024 | 2 | 58.99 / 201.502 | 22.03 / 27.221 |
| 1,024 | 3 | 81.52 / 301.606 | 15.55 / 15.676 |
| 1,024 | 4 | 46.21 / 159.234 | 18.22 / 19.463 |
| 4,096 | 1 | 129.00 / 393.640 | 57.11 / 56.510 |
| 4,096 | 2 | 112.45 / 361.781 | 67.32 / 67.076 |
| 4,096 | 3 | 104.49 / 336.370 | 51.89 / 50.448 |
| 4,096 | 4 | 107.34 / 346.406 | 51.89 / 50.406 |

Process CPU sums user and system time over threads. This was a shared host.
The timing excludes file generation, publication, idle handle cleanup,
workerd, indexing and user queries. Synchronous file operations can delay
other handlers, especially on cold or slow filesystems. Both arms still scale
linearly in files and bytes. Keep descriptor retention opt-in pending
matched end-to-end trials with concurrent app traffic. This screen measures
neither hosted cost nor sustainable throughput nor commit-to-query latency.
